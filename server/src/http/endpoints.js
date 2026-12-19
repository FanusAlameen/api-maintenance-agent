import express from 'express';
import { deleteEndpoint, findEndpoint, insertEndpoint, listEndpoints, updateEndpoint }
  from '../db/endpoints.js';
import { createEndpointInput, endpointId, parseEndpointUrl, patchEndpointInput }
  from '../endpoints/validation.js';

function sendError(response, status, code, message, fields) {
  return response.status(status).json({ error: { code, message, ...(fields && { fields }) } });
}

function notFound(response) {
  return sendError(response, 404, 'NOT_FOUND', 'Endpoint not found.');
}

function validateBody(schema) {
  return (request, response, next) => {
    const result = schema.safeParse(request.body);
    if (!result.success) {
      const fields = [...new Set(result.error.issues.map(({ path }) => path.join('.') || 'body'))];
      return sendError(response, 400, 'INVALID_INPUT', 'Invalid endpoint configuration.', fields);
    }
    request.body = result.data;
    next();
  };
}

export function createEndpointsRouter(db, allowedHosts, databaseGate) {
  const router = express.Router();
  const parseJson = express.json({ limit: '32kb', inflate: false });
  const access = (handler) => (request, response) => databaseGate
    ? databaseGate.run(() => handler(request, response))
    : handler(request, response);

  function requireJson(request, response, next) {
    const mediaType = request.get('Content-Type')?.split(';', 1)[0].trim().toLowerCase();
    if (mediaType !== 'application/json') {
      return sendError(response, 415, 'UNSUPPORTED_MEDIA_TYPE', 'Use application/json.');
    }
    next();
  }

  function validateDestination(fields, response) {
    const url = parseEndpointUrl(fields.url);
    if (!url || !allowedHosts.has(url.hostname)) {
      sendError(response, 400, 'DESTINATION_DENIED', 'Endpoint hostname is not allowed.', ['url']);
      return false;
    }
    fields.url = url.href;
    return true;
  }

  router.param('id', (request, response, next, id) => {
    if (!endpointId.safeParse(id).success) {
      return sendError(response, 400, 'INVALID_INPUT', 'Invalid endpoint ID.', ['id']);
    }
    next();
  });

  router.post('/', requireJson, parseJson, validateBody(createEndpointInput), access((request, response) => {
    if (!validateDestination(request.body, response)) return;
    const endpoint = insertEndpoint(db, request.body);
    if (!endpoint) return sendError(response, 409, 'REGISTRY_FULL', 'The endpoint limit is 10.');
    response.location('/api/endpoints/' + endpoint.id).status(201).json(endpoint);
  }));

  router.get('/', access((_request, response) => response.json(listEndpoints(db))));

  router.get('/:id', access((request, response) => {
    const endpoint = findEndpoint(db, request.params.id);
    return endpoint ? response.json(endpoint) : notFound(response);
  }));

  router.patch('/:id', requireJson, parseJson, validateBody(patchEndpointInput), access((request, response) => {
    const existing = findEndpoint(db, request.params.id);
    if (!existing) return notFound(response);

    const changes = request.body;
    const endpoint = { ...existing, ...changes };
    if ((changes.url !== undefined || changes.enabled === true)
      && !validateDestination(endpoint, response)) return;
    const updated = updateEndpoint(db, endpoint);
    return updated ? response.json(updated) : notFound(response);
  }));

  router.delete('/:id', access((request, response) => {
    if (!deleteEndpoint(db, request.params.id)) return notFound(response);
    response.status(204).end();
  }));

  router.use((_request, response) => notFound(response));
  router.use((error, _request, response, next) => {
    if (response.headersSent) return next(error);
    if (error.type === 'entity.too.large') {
      return sendError(response, 413, 'BODY_TOO_LARGE', 'Request body exceeds 32 KiB.');
    }
    if (error.status === 415) {
      return sendError(response, 415, 'UNSUPPORTED_MEDIA_TYPE', 'Unsupported request encoding.');
    }
    if (error instanceof URIError || error.status === 400) {
      return sendError(response, 400, 'INVALID_INPUT', 'Malformed request.');
    }
    console.error('Endpoint registry operation failed.');
    return sendError(response, 500, 'INTERNAL_ERROR', 'Endpoint registry operation failed.');
  });

  return router;
}
