import { Router } from 'express';
import { listTemplates, getTemplateBySlug } from '../services/workspaceStore.js';

export const templatesRouter = Router();

templatesRouter.get('/', async (_req, res, next) => {
  try {
    const templates = await listTemplates();
    res.json({ templates });
  } catch (err) {
    next(err);
  }
});

templatesRouter.get('/:slug', async (req, res, next) => {
  try {
    const template = await getTemplateBySlug(req.params.slug);
    if (!template) {
      return res.status(404).json({ error: 'Template not found' });
    }
    res.json({ template });
  } catch (err) {
    next(err);
  }
});
