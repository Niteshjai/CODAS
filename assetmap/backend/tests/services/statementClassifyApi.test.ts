import { describe, it, expect, beforeAll, afterAll } from '../testFramework';
import { pool } from '../../src/db/connection';
import { buildApiApp } from '../../src/runtime/httpApp';
import { signServiceToken } from '../../src/platform/serviceToken';
import { setClaudeForTests } from '../../src/ai/claudeClient';
import { maskForPrompt } from '../../src/classifier/piiMasker';
import { buildClassificationPrompt, toAiItem } from '../../src/classifier/classificationPipeline';

// POST /internal/spend/classify: the B2B gateway classifies bank-statement rows (ADR 0014). Caller `gateway`
// only; rules and the global merchant map without a user; the AI tier only when asked; nothing persisted or
// learned; token usage returned for the gateway to meter.

const tok = (from: string) => signServiceToken({ from, to: 'spend' });
const calls: any[] = [];
let reply: (req: any) => any = () => ({ results: [] });

// A stand-in for the Anthropic SDK: records the request and answers from `reply`.
const fakeClaude: any = {
  messages: {
    create: async (req: any) => {
      calls.push(req);
      return { stop_reason: 'end_turn', content: [{ type: 'text', text: JSON.stringify(reply(req)) }], usage: { input_tokens: 321, output_tokens: 45 } };
    },
  },
};

const SURE = { key: 'sure', narration: 'ATM-CASH-WDL-SOME BRANCH', amountPaise: 500000, type: 'debit', date: '2026-05-05' };
const SALARY = { key: 'sal', narration: 'NEFT-ACME LTD-SALARY MAY', amountPaise: 6200000, type: 'credit', date: '2026-05-31' };
const UNSURE = { key: 'unsure', narration: 'XQZ PLM 7 REF PAN ABCDE1234F', amountPaise: 750000, type: 'credit', date: '2026-05-20' };

const counts = async () => (await pool.query(`SELECT
  (SELECT count(*) FROM merchant_category_map)::int AS m,
  (SELECT count(*) FROM merchant_category_votes)::int AS v,
  (SELECT count(*) FROM classified_transactions)::int AS c`)).rows[0];

export function registerStatementClassifyApiTests() {
  describe('internal classify route for bank statements (gateway only, no user scope, no persistence)', () => {
    let app: Awaited<ReturnType<typeof buildApiApp>>;
    const post = (body: unknown, from = 'gateway') =>
      app.inject({ method: 'POST', url: '/internal/spend/classify', headers: { 'x-service-token': tok(from), 'content-type': 'application/json' }, payload: JSON.stringify(body) });

    beforeAll(async () => {
      app = await buildApiApp({ services: ['spend'], logger: false });
      setClaudeForTests(fakeClaude);
    });
    afterAll(async () => {
      setClaudeForTests(undefined);
      await app.close();
    });

    it('only the gateway may call it; no token and other services are refused', async () => {
      expect((await post({ items: [SURE], ai: false }, 'accounts')).statusCode).toBe(403);
      expect((await post({ items: [SURE], ai: false }, 'identity')).statusCode).toBe(403);
      const noToken = await app.inject({ method: 'POST', url: '/internal/spend/classify', headers: { 'content-type': 'application/json' }, payload: JSON.stringify({ items: [SURE], ai: false }) });
      expect([401, 403]).toContain(noToken.statusCode);
      expect((await post({ items: [SURE], ai: false })).statusCode).toBe(200);
    });

    it('validates the body: batch cap, duplicate keys, unknown fields, bad dates', async () => {
      const many = Array.from({ length: 201 }, (_, i) => ({ ...SURE, key: `k${i}` }));
      expect((await post({ items: many, ai: false })).statusCode).toBe(400);
      expect((await post({ items: [], ai: false })).statusCode).toBe(400);
      expect((await post({ items: [SURE, SURE], ai: false })).statusCode).toBe(400);
      expect((await post({ items: [{ ...SURE, date: '05/05/2026' }], ai: false })).statusCode).toBe(400);
      expect((await post({ items: [SURE] })).statusCode).toBe(400);
      expect((await post({ items: [SURE], ai: false, userId: 'x' })).statusCode).toBe(400);
      const err = JSON.stringify((await post({ items: [{ ...SURE, narration: 'SECRET-NARRATION-TEXT', amountPaise: -1 }], ai: false })).json());
      expect(err.includes('SECRET-NARRATION-TEXT')).toBe(false);
    });

    it('ai false: rules and the global map classify, nothing is sent to Claude, nothing is persisted or learned', async () => {
      calls.length = 0;
      const before = await counts();
      const r = await post({ items: [SURE, SALARY, UNSURE], ai: false });
      expect(r.statusCode).toBe(200);
      const d = r.json().data;
      expect(calls.length).toBe(0);
      expect(d.aiUsage).toBeNull();
      expect(d.results.map((x: any) => x.key)).toEqual(['sure', 'sal', 'unsure']);
      const byKey = Object.fromEntries(d.results.map((x: any) => [x.key, x]));
      expect(byKey.sure.category).toBe('ATM');
      expect(byKey.sure.needsReview).toBe(false);
      expect(byKey.sure.classifiedBy).toBe('rule_engine');
      expect(byKey.sal.categoryGroup).toBe('revenue');
      expect(byKey.unsure.needsReview).toBe(true);
      expect(byKey.unsure.layer).toBe('fallback');
      expect(byKey.unsure.confidence).toBeLessThan(70);
      expect(['not_needed', 'disabled']).toContain(d.aiStatus);
      for (const x of d.results) {
        for (const f of ['category', 'subcategory', 'categoryGroup', 'confidence', 'layer', 'classifiedBy', 'isRecurring', 'isEmi', 'needsReview', 'merchantName', 'mode']) expect(f in x).toBe(true);
        expect(x.layer === 'rules' || x.layer === 'global_map' || x.layer === 'fallback' || x.layer === 'ai').toBe(true);
      }
      expect(await counts()).toEqual(before);
    });

    it('ai true: only the unsure rows reach Claude, masked, and the usage comes back; labels are marked as AI and nothing is learned', async () => {
      calls.length = 0;
      reply = () => ({ results: [{ index: 0, category: 'BUSINESS_INCOME', subcategory: '', confidence: 90, reason: 'looks like a business receipt' }] });
      const before = await counts();
      const r = await post({ items: [SURE, SALARY, UNSURE], ai: true });
      expect(r.statusCode).toBe(200);
      const d = r.json().data;
      expect(calls.length).toBe(1);
      const prompt: string = calls[0].messages[0].content;
      expect(prompt.includes('XQZ PLM')).toBe(true);
      expect(prompt.includes('ABCDE1234F')).toBe(false);
      expect(prompt.includes('[PAN]')).toBe(true);
      expect(prompt.includes('ATM-CASH')).toBe(false);
      expect(prompt.includes('ACME')).toBe(false);
      expect(prompt.includes('7500')).toBe(false);          // amounts go as bands
      expect(d.aiStatus).toBe('used');
      expect(d.aiUsage).toEqual({ inputTokens: 321, outputTokens: 45, model: 'claude-haiku-5-5', calls: 1 });
      const u = d.results.find((x: any) => x.key === 'unsure');
      expect(u.layer).toBe('ai');
      expect(u.classifiedBy).toBe('claude_ai');
      expect(u.category).toBe('BUSINESS_INCOME');
      expect(d.results.find((x: any) => x.key === 'sure').layer === 'ai').toBe(false);
      expect(await counts()).toEqual(before);                 // even a confident AI label is not remembered
    });

    it('ai true but Claude is down: the rule labels are kept and the status says unavailable', async () => {
      setClaudeForTests({ messages: { create: async () => { throw new Error('boom'); } } } as any);
      try {
        const d = (await post({ items: [UNSURE], ai: true })).json().data;
        expect(d.aiStatus).toBe('unavailable');
        expect(d.aiUsage).toBeNull();
        expect(d.results[0].needsReview).toBe(true);
        expect(d.results[0].layer).toBe('fallback');
      } finally {
        setClaudeForTests(fakeClaude);
      }
    });

    it('the PAN is masked before anything reaches a prompt, in any case and between separators', () => {
      expect(maskForPrompt('NEFT-ABCDE1234F-SALARY')).toBe('NEFT-[PAN]-SALARY');
      expect(maskForPrompt('pan abcde1234f done').includes('abcde1234f')).toBe(false);
      const p = buildClassificationPrompt([toAiItem({ key: 'k', narration: 'TAX REFUND PAN AAAPL1234C', amountPaise: 10000, type: 'credit', date: new Date('2026-05-01') }, 0, 'Tax Refund')], []);
      expect(p.includes('AAAPL1234C')).toBe(false);
    });
  });
}
