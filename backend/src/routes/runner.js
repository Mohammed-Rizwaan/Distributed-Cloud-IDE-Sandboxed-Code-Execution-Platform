import { Router } from 'express';
import { scriptRunner } from '../services/scriptRunner.js';
import { ptyManager } from '../services/ptyManager.js';
import { runSecurityAudit } from '../services/securityAuditor.js';

export const runnerRouter = Router();

/**
 * POST /api/runner/execute
 * Executes a short script with sub-second warm execution (JS VM) or
 * isolated subprocess (Python, C++, Shell).
 */
runnerRouter.post('/execute', async (req, res, next) => {
  try {
    const { language = 'javascript', code = '', timeoutMs } = req.body || {};
    if (typeof code !== 'string') {
      return res.status(400).json({ error: 'code must be a string' });
    }
    const result = await scriptRunner.run({ language, code, timeoutMs });
    res.json({ result });
  } catch (err) {
    next(err);
  }
});

/**
 * GET /api/runner/terminals
 * Lists active PTY terminal sessions (optionally filtered by workspaceId).
 */
runnerRouter.get('/terminals', (req, res) => {
  const sessions = ptyManager.listSessions(req.query.workspaceId).map((s) => s.toJSON());
  res.json({ terminals: sessions });
});

/**
 * GET /api/runner/security-audit
 * Runs automated container-escape, network-isolation, and sandbox-policy checks.
 */
runnerRouter.get('/security-audit', async (_req, res, next) => {
  try {
    const report = await runSecurityAudit();
    res.json(report);
  } catch (err) {
    next(err);
  }
});
