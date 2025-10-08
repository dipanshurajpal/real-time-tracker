

const express = require('express');
const bodyParser = require('body-parser');
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const http = require('http');
const WebSocket = require('ws');
const cors = require('cors');

const PORT = process.env.PORT || 3000;
const ISSUES_FILE = path.join(__dirname, 'issues.json');

const app = express();
app.use(bodyParser.json());
app.use(cors());
app.use(express.static(path.join(__dirname, 'public')));

function readIssues() {
  try {
    const raw = fs.readFileSync(ISSUES_FILE, 'utf8');
    return JSON.parse(raw || '[]');
  } catch (e) {
    console.warn('Could not read issues.json, returning empty list.', e);
    return [];
  }
}

function writeIssues(issues) {
  fs.writeFileSync(ISSUES_FILE, JSON.stringify(issues, null, 2), 'utf8');
}

/**
 * Commit issues.json using Git. Two-step: git add then git commit
 * Keep this non-blocking and safe: if git isn't initialized or commit fails, log error but don't crash.
 */
function gitCommit(message) {
  // sanitize message (remove newlines)
  const safeMsg = String(message).replace(/["`$\\]/g, '').replace(/\n/g, ' ');
  execFile('git', ['add', 'issues.json'], { cwd: __dirname }, (err, stdout, stderr) => {
    if (err) {
      console.warn('git add failed (is this a git repo?):', err.message);
      return;
    }
    execFile('git', ['commit', '-m', safeMsg], { cwd: __dirname }, (err2, stdout2, stderr2) => {
      if (err2) {
        // common: nothing to commit, or user not configured
        console.warn('git commit failed:', err2.message);
        return;
      }
      console.log('Committed to git:', safeMsg);
    });
  });
}

/**
 * Broadcast to all connected WS clients
 */
let wss; // assigned after server created
function broadcastPayload(payload) {
  if (!wss) return;
  const data = JSON.stringify(payload);
  wss.clients.forEach((client) => {
    if (client.readyState === WebSocket.OPEN) {
      client.send(data);
    }
  });
}

/** Utilities */
function nextId(issues) {
  if (!Array.isArray(issues) || issues.length === 0) return 1;
  return issues.reduce((max, it) => Math.max(max, it.id || 0), 0) + 1;
}
function nowISO() {
  return new Date().toISOString();
}

/** REST API */

/**
 * GET /api/issues
 * Return list of issues (full objects)
 */
app.get('/api/issues', (req, res) => {
  const issues = readIssues();
  res.json(issues);
});

/**
 * POST /api/issues
 * Create a new issue
 * body: { title, description, createdBy }
 */
app.post('/api/issues', (req, res) => {
  const { title, description, createdBy } = req.body || {};
  if (!title || !createdBy) {
    return res.status(400).json({ error: 'title and createdBy required' });
  }
  const issues = readIssues();
  const id = nextId(issues);
  const issue = {
    id,
    title,
    description: description || '',
    status: 'Open',
    createdBy,
    createdAt: nowISO(),
    comments: []
  };
  issues.push(issue);
  writeIssues(issues);

  // commit this change
  gitCommit(`Issue #${id} created by ${createdBy}: ${title}`);

  // broadcast
  broadcastPayload({ type: 'issue_created', issue });

  res.status(201).json(issue);
});

/**
 * PUT /api/issues/:id
 * Update issue fields (title, description, status)
 * body: { title?, description?, status?, updatedBy }
 */
app.put('/api/issues/:id', (req, res) => {
  const { id } = req.params;
  const { title, description, status, updatedBy } = req.body || {};
  const issues = readIssues();
  const idx = issues.findIndex((i) => String(i.id) === String(id));
  if (idx === -1) return res.status(404).json({ error: 'issue not found' });

  const issue = issues[idx];
  const changes = [];
  if (title !== undefined && title !== issue.title) {
    changes.push(`title: "${issue.title}" -> "${title}"`);
    issue.title = title;
  }
  if (description !== undefined && description !== issue.description) {
    changes.push('description updated');
    issue.description = description;
  }
  if (status !== undefined && status !== issue.status) {
    changes.push(`status: ${issue.status} -> ${status}`);
    issue.status = status;
  }
  issue.updatedAt = nowISO();
  if (updatedBy) issue.updatedBy = updatedBy;

  writeIssues(issues);

  // commit
  const author = updatedBy || 'Unknown';
  const commitMsg = changes.length > 0
    ? `Issue #${id} updated by ${author}: ${changes.join('; ')}`
    : `Issue #${id} touched by ${author}`;
  gitCommit(commitMsg);

  // broadcast
  broadcastPayload({ type: 'issue_updated', issue });

  res.json(issue);
});

/**
 * POST /api/issues/:id/comments
 * Add a comment
 * body: { author, text }
 */
app.post('/api/issues/:id/comments', (req, res) => {
  const { id } = req.params;
  const { author, text } = req.body || {};
  if (!author || !text) return res.status(400).json({ error: 'author and text required' });

  const issues = readIssues();
  const idx = issues.findIndex((i) => String(i.id) === String(id));
  if (idx === -1) return res.status(404).json({ error: 'issue not found' });

  const comment = { author, text, createdAt: nowISO() };
  issues[idx].comments.push(comment);
  writeIssues(issues);

  gitCommit(`Comment on Issue #${id} by ${author}: ${text.substring(0, 80)}`);

  broadcastPayload({ type: 'comment_added', issueId: Number(id), comment });

  res.status(201).json(comment);
});

/** Create HTTP server and WS server */
const server = http.createServer(app);
wss = new WebSocket.Server({ server });

// simple heartbeat handling (ping/pong)
wss.on('connection', (ws) => {
  console.log('WS client connected');
  // Optionally send the current issues on connect
  ws.send(JSON.stringify({ type: 'initial', issues: readIssues() }));

  ws.on('message', (raw) => {
    // For now, we don't expect clients to send ws messages beyond pings
    // But you could extend this to allow WS-based create/update if desired
    try {
      const msg = JSON.parse(raw);
      // handle if needed...
    } catch (e) {
      // ignore non-json pings
    }
  });

  ws.on('close', () => {
    console.log('WS client disconnected');
  });
});

server.listen(PORT, () => {
  console.log(`Server listening on http://localhost:${PORT}`);
  console.log(`WebSocket available at ws://localhost:${PORT}`);
});
