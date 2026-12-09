'use strict';

const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const yaml = require('js-yaml');

const root = path.resolve(__dirname, '../..');
const configPath = 'scripts/dashboard/openrouter-litellm.yaml';

test('OpenRouter gateway packages only explicit free models with a zero-price ceiling', () => {
  const config = yaml.load(readFileSync(path.join(root, configPath), 'utf8'));
  assert.deepEqual(config.model_list.map(entry => entry.model_name), [
    'recursive/flint-v1.1:free', 'particle-ai/particle-1:free',
  ]);
  for (const { model_name: alias, litellm_params: params } of config.model_list) {
    assert.equal(params.model, `openrouter/${alias}`);
    assert.equal(params.api_base, 'https://openrouter.ai/api/v1');
    assert.equal(params.api_key, 'os.environ/OPENROUTER_API_KEY');
    assert.deepEqual(params.extra_body, { provider: { max_price: { prompt: 0, completion: 0 } } });
  }
  assert.ok(!config.router_settings?.fallbacks);
  assert.ok(!config.litellm_settings?.fallbacks);
  assert.equal(config.litellm_settings.num_retries, 0);
  assert.equal(config.general_settings.master_key, 'os.environ/ECC_DASHBOARD_MODEL_TOKEN');
  const packageJson = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'));
  assert.ok(packageJson.files.includes(configPath));
});
