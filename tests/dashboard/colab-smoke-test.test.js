'use strict';

const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const test = require('node:test');
const { runRehearsal } = require('../../scripts/dashboard/colab-smoke-test.cjs');
const { createNvidiaTools } = require('../../scripts/dashboard/nvidia-tools.cjs');

test('runRehearsal completes vision chat, plan intake, approval and execution against a mock local server', async () => {
  let sawVision = false;
  let sawWriteTool = false;

  const outcome = await runRehearsal({
    baseUrl: 'http://127.0.0.1:8000/v1',
    model: 'Qwen/Qwen2.5-VL-7B-Instruct',
    readyTimeoutMs: 5000,
    stepTimeoutMs: 15000,
    log: () => {},
    nvidiaTools: opts => createNvidiaTools({
      ...opts,
      testNode: async ({ directory, paths }) => {
        const cleanEnv = { ...process.env };
        delete cleanEnv.NODE_TEST_CONTEXT;
        const output = execFileSync(process.execPath, ['--test', '--test-reporter=tap', ...paths], {
          cwd: directory, encoding: 'utf8', env: cleanEnv,
        });
        return { exitCode: 0, output };
      },
    }),
    localFetch: async (url, req) => {
      if (String(url).endsWith('/models')) {
        return Response.json({ data: [{ id: 'Qwen/Qwen2.5-VL-7B-Instruct' }] });
      }
      const body = JSON.parse(req.body);
      const system = body.messages[0].content;
      const user = body.messages[1].content;
      const toolResults = body.messages.filter(m => m.role === 'tool');

      if (system.includes('elige revisores ECC')) {
        return Response.json({
          choices: [{
            message: {
              role: 'assistant',
              content: JSON.stringify({
                operation: null,
                architecture: false,
                reviewers: [],
                security: false,
                summary: 'Crear sum.cjs y su prueba',
                criteria: ['sum(2, 3) === 5'],
                assignments: [],
                slices: [{ title: 'Función suma', criteria: ['sum(2, 3) === 5'] }],
              }),
            },
            finish_reason: 'stop',
          }],
        });
      }
      if (system.includes('Responde la pregunta usando el contexto del proyecto')) {
        if (Array.isArray(user) && user.some(p => p.type === 'image_url')) sawVision = true;
        return Response.json({
          choices: [{ message: { role: 'assistant', content: JSON.stringify({ text: 'Recibí la imagen PNG.' }) }, finish_reason: 'stop' }],
        });
      }
      if (system.includes('Representa al agente ECC tdd-guide')) {
        if (toolResults.length === 0) {
          sawWriteTool = true;
          return Response.json({
            choices: [{
              message: {
                role: 'assistant',
                content: null,
                tool_calls: [
                  { id: 'c1', type: 'function', function: { name: 'write_file', arguments: JSON.stringify({ path: 'sum.cjs', content: 'module.exports = (a, b) => a + b;\n' }) } },
                  { id: 'c2', type: 'function', function: { name: 'write_file', arguments: JSON.stringify({ path: 'sum.test.cjs', content: "const test = require('node:test');\nconst assert = require('node:assert/strict');\nconst sum = require('./sum.cjs');\ntest('sum', () => assert.equal(sum(2, 3), 5));\n" }) } },
                ],
              },
              finish_reason: 'tool_calls',
            }],
          });
        }
        if (toolResults.length === 2) {
          return Response.json({
            choices: [{
              message: {
                role: 'assistant',
                content: null,
                tool_calls: [
                  { id: 'c3', type: 'function', function: { name: 'run_node_tests', arguments: JSON.stringify({ paths: ['sum.test.cjs'] }) } },
                ],
              },
              finish_reason: 'tool_calls',
            }],
          });
        }
      }
      return Response.json({
        choices: [{
          message: {
            role: 'assistant',
            content: JSON.stringify({ text: 'Hito verificado', verified: true, evidence: ['sum.test.cjs pasó'] }),
          },
          finish_reason: 'stop',
        }],
      });
    },
  });

  assert.equal(sawVision, true);
  assert.equal(sawWriteTool, true);
  assert.equal(outcome.model, 'Qwen/Qwen2.5-VL-7B-Instruct');
  assert.ok(outcome.files.includes('sum.cjs'));
  assert.ok(outcome.files.includes('sum.test.cjs'));
  assert.equal(outcome.run.status, 'completed');
});
