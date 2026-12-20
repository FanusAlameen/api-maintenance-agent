import express from 'express';
import { z } from 'zod';
import { endpointId } from '../endpoints/validation.js';
import { findIncident, listIncidentHistory, listIncidents } from '../db/incidents.js';

const integer = z.string().regex(/^\d+$/).transform(Number);
const page = z.strictObject({ limit: integer.pipe(z.number().int().min(1).max(100)).optional(),
  offset: integer.pipe(z.number().int().min(0).max(1000000)).optional() });
const filters = page.extend({ status: z.enum(['open', 'resolved', 'superseded']).optional(), endpointId: endpointId.optional() });

function error(response, status, code, message) {
  return response.status(status).json({ error: { code, message } });
}

export function createIncidentsRouter(db, databaseGate) {
  const router = express.Router();
  const access = (handler) => (request, response) => {
    const operation = () => handler(request, response);
    return databaseGate ? databaseGate.run(operation) : operation();
  };
  router.use((_request, response, next) => { response.set('Cache-Control', 'no-store'); next(); });
  router.param('id', (_request, response, next, id) => {
    if (!endpointId.safeParse(id).success) return error(response, 400, 'INVALID_INPUT', 'Invalid incident ID.');
    next();
  });
  router.get('/', access((request, response) => response.json(listIncidents(db, filters.parse(request.query)))));
  router.get('/:id', access((request, response) => {
    z.strictObject({}).parse(request.query);
    const incident = findIncident(db, request.params.id);
    return incident ? response.json(incident) : error(response, 404, 'NOT_FOUND', 'Incident not found.');
  }));
  router.get('/:id/history', access((request, response) => {
    const options = page.parse(request.query);
    if (!findIncident(db, request.params.id)) return error(response, 404, 'NOT_FOUND', 'Incident not found.');
    return response.json(listIncidentHistory(db, request.params.id, options));
  }));
  router.use((_request, response) => error(response, 404, 'NOT_FOUND', 'Incident not found.'));
  router.use((failure, _request, response, next) => {
    if (response.headersSent) return next(failure);
    if (failure instanceof z.ZodError || failure instanceof URIError || failure.status === 400) {
      return error(response, 400, 'INVALID_INPUT', 'Invalid incident request.');
    }
    console.error('Incident query failed.');
    return error(response, 500, 'INTERNAL_ERROR', 'Incident query failed.');
  });
  return router;
}
