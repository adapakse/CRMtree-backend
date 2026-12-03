'use strict';

const { DEFAULT_SIGNALS } = require('../services/tenantIcpConfigService');
const { buildSystemPrompt, PROMPT_STATIC_HEADER } = require('../services/prospectEnrichmentService');

const activeSignals = DEFAULT_SIGNALS.filter(signal => signal.active);
const clientProfile = 'Szukamy agencji PR i marek kosmetycznych, które zlecają pakowanie paczek.';

describe('buildSystemPrompt — tenant client profile', () => {
  test('without a profile keeps the default CRMtree prompt', () => {
    const prompt = buildSystemPrompt(activeSignals);
    expect(prompt.startsWith(PROMPT_STATIC_HEADER)).toBe(true);
    expect(prompt).toContain('pasuje lub nie pasuje do CRMtree');
  });

  test('with a profile describes that tenant instead of CRMtree', () => {
    const prompt = buildSystemPrompt([{ key: 'k', label: 'L', ai_definition: 'D' }], clientProfile);
    expect(prompt).toContain(clientProfile);
    expect(prompt).not.toContain('CRMtree');
    expect(prompt).toContain('recall-first');
  });
});
