// ──────────────────────────────────────────────
// A tiny in-memory DynamoDB, for testing lib/db.js without AWS.
// ──────────────────────────────────────────────
// Speaks the real wire protocol (JSON over HTTP, X-Amz-Target), so the AWS SDK
// talks to it unchanged: point AWS_ENDPOINT_URL_DYNAMODB at it. Covers only what
// db.js uses — GetItem, PutItem (with the lock's one condition), DeleteItem,
// BatchWriteItem, and Scan with its two filters, a projection and paging — and
// can hand back some batch writes as unprocessed, to test the retry.

import { createServer } from 'node:http';

export async function startFakeDynamo({ pageSize = 50 } = {}) {
  const items = new Map();       // key (date) → item, in DynamoDB's attribute-value form
  const state = { unprocessedOnce: 0, batchCalls: 0 };

  const conditionHolds = (req, current) => {
    if (!req.ConditionExpression) return true;
    // The lock's condition: 'attribute_not_exists(#d) OR #t < :cutoff'.
    if (!current) return true;
    const t = Number(current[req.ExpressionAttributeNames['#t']]?.N);
    return t < Number(req.ExpressionAttributeValues[':cutoff'].N);
  };

  const filterHolds = (req, item) => {
    const f = req.FilterExpression;
    if (!f) return true;
    if (f === 'attribute_exists(advances)') return 'advances' in item;
    if (f === 'begins_with(#d, :p)') return item.date.S.startsWith(req.ExpressionAttributeValues[':p'].S);
    throw new Error(`fake dynamo: unsupported filter ${f}`);
  };

  const project = (req, item) => {
    if (!req.ProjectionExpression) return item;
    const names = req.ExpressionAttributeNames || {};
    const fields = req.ProjectionExpression.split(',').map(s => s.trim()).map(f => names[f] || f);
    return Object.fromEntries(fields.filter(f => f in item).map(f => [f, item[f]]));
  };

  const ops = {
    GetItem: req => {
      const item = items.get(req.Key.date.S);
      return item ? { Item: item } : {};
    },
    PutItem: req => {
      const key = req.Item.date.S;
      if (!conditionHolds(req, items.get(key))) {
        const err = new Error('The conditional request failed');
        err.type = 'com.amazonaws.dynamodb.v20120810#ConditionalCheckFailedException';
        throw err;
      }
      items.set(key, req.Item);
      return {};
    },
    DeleteItem: req => { items.delete(req.Key.date.S); return {}; },
    BatchWriteItem: req => {
      state.batchCalls++;
      const [table, requests] = Object.entries(req.RequestItems)[0];
      // Hand the last few back once, as DynamoDB does under load.
      const keepBack = state.unprocessedOnce ? requests.slice(-state.unprocessedOnce) : [];
      state.unprocessedOnce = 0;
      for (const r of requests.slice(0, requests.length - keepBack.length)) {
        if (r.PutRequest) items.set(r.PutRequest.Item.date.S, r.PutRequest.Item);
        else items.delete(r.DeleteRequest.Key.date.S);
      }
      return { UnprocessedItems: keepBack.length ? { [table]: keepBack } : {} };
    },
    Scan: req => {
      const keys = [...items.keys()].sort();
      const start = req.ExclusiveStartKey ? keys.indexOf(req.ExclusiveStartKey.date.S) + 1 : 0;
      // Like DynamoDB, a page is cut by what is read, before the filter.
      const page = keys.slice(start, start + pageSize);
      const out = { Items: page.map(k => items.get(k)).filter(it => filterHolds(req, it)).map(it => project(req, it)) };
      if (start + pageSize < keys.length) out.LastEvaluatedKey = { date: { S: page[page.length - 1] } };
      return out;
    },
  };

  const server = createServer((req, res) => {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      const op = String(req.headers['x-amz-target']).split('.').pop();
      res.setHeader('content-type', 'application/x-amz-json-1.0');
      try {
        if (!ops[op]) throw new Error(`fake dynamo: unsupported operation ${op}`);
        res.end(JSON.stringify(ops[op](JSON.parse(body))));
      } catch (err) {
        res.statusCode = 400;
        res.end(JSON.stringify({ __type: err.type || 'com.amazonaws.dynamodb.v20120810#ValidationException', message: err.message }));
      }
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    items,
    state,
    close: () => new Promise(resolve => server.close(resolve)),
  };
}

/** Point the AWS SDK at a fake, with throwaway credentials. Call before importing lib/db.js. */
export function useFakeDynamo(url) {
  Object.assign(process.env, {
    AWS_ENDPOINT_URL_DYNAMODB: url, AWS_REGION: 'ap-southeast-1',
    AWS_ACCESS_KEY_ID: 'test', AWS_SECRET_ACCESS_KEY: 'test', TABLE_NAME: 'ihsg-adl-test',
  });
}
