import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { DEFAULT_CONFIG } from '../core/config';
import type { Feature, FunctionalityRegistry } from '../core/types';
import { buildEvidencePacket, renderPacketForPrompt } from './packet';

/**
 * Regression tests for §16.10: a feature whose evidence exceeded the excerpt
 * budget lost the overflow silently - `source_excerpts` just stopped, with no
 * record anywhere of what got left out or that anything had been cut at all.
 * The model (and any report) could not tell "this is everything" from "this
 * is some of it".
 */

function featureWithManyValidations(count: number): Feature {
  const validations = Array.from({ length: count }, (_, i) => ({
    rule_id: `RULE_${i}`,
    kind: 'required' as const,
    description: `Field ${i} is required`,
    field: `field${i}`,
    message: undefined,
    layer: 'frontend' as const,
    evidence: {
      evidence_id: `EV_RULE_${i}`,
      file: 'form.cfm',
      line_start: i * 10 + 1,
      line_end: i * 10 + 8,
      type: 'ast-node' as const,
      confidence: 0.9,
      verification: 'verified' as const,
    },
  }));

  return {
    feature_id: 'FEAT_ONE',
    name: 'A feature with a lot of evidence',
    module_id: 'MOD_ONE',
    category: 'crud',
    description: '',
    implementation: {
      frontend_components: [],
      entry_points: [],
      event_handlers: [],
      api_calls: [],
      routes: [],
      backend_controllers: [],
      backend_functions: [],
      services: [],
      database_entities: [],
    },
    ui_elements: [],
    validations,
    auth_requirements: [],
    flows: [],
    state_models: [],
    related_features: [],
    source_evidence: [],
    analysis_coverage: { frontend: 'complete', api: 'none', backend: 'none', database: 'none' },
    overall_status: 'partially_analyzed',
    evidence_status: 'verified_static',
    known_unknowns: [],
    testability: 'high',
    risk_score: 50,
    confidence: 0.8,
  } as unknown as Feature;
}

function registryFixture(feature: Feature): FunctionalityRegistry {
  return {
    run_id: 'test-run',
    application_name: 'Test',
    modules: [{ module_id: 'MOD_ONE', name: 'M', confidence: 0.9, files: [], layers: {} as never, submodules: [], grouping_evidence: [], root_directories: [], technologies: [], frameworks: [], analysis_status: 'pending', user_overridden: false }],
    features: [feature],
    api_bindings: [],
    relationships: [],
    unknowns: [],
    coverage_obligations: [],
    stats: {} as never,
  } as unknown as FunctionalityRegistry;
}

// 8-line excerpts per rule; this many rules comfortably exceeds any
// reasonable budget, and a tiny explicit budget makes the test deterministic
// regardless of the platform's default.
function readFileFixture() {
  const line = 'x'.repeat(10);
  const content = Array.from({ length: 500 }, () => line).join('\n');
  return () => content;
}

describe('evidence packet overflow transparency', () => {
  it('reports truncated: false and zero excluded when everything fits', () => {
    const feature = featureWithManyValidations(2);
    const config = { ...DEFAULT_CONFIG, testIntelligence: { ...DEFAULT_CONFIG.testIntelligence, maxExcerptLinesPerPacket: 1000 } };
    const packet = buildEvidencePacket(feature, { registry: registryFixture(feature), readFile: readFileFixture() as never, config });

    assert.equal(packet.evidence_overflow.truncated, false);
    assert.equal(packet.evidence_overflow.excluded.length, 0);
    assert.equal(packet.evidence_overflow.included_count, packet.evidence_overflow.total_candidates);
  });

  it('records what was excluded, not just that something was', () => {
    const feature = featureWithManyValidations(20);
    const config = { ...DEFAULT_CONFIG, testIntelligence: { ...DEFAULT_CONFIG.testIntelligence, maxExcerptLinesPerPacket: 30 } };
    const packet = buildEvidencePacket(feature, { registry: registryFixture(feature), readFile: readFileFixture() as never, config });

    assert.equal(packet.evidence_overflow.truncated, true);
    assert.ok(packet.evidence_overflow.excluded.length > 0);
    assert.equal(packet.evidence_overflow.total_candidates, packet.evidence_overflow.included_count + packet.evidence_overflow.excluded.length);

    // Every excluded item is identifiable, not just counted.
    for (const item of packet.evidence_overflow.excluded) {
      assert.ok(item.file);
      assert.ok(item.lines);
    }
  });

  it('tells the model explicitly when evidence was left out, rather than presenting a partial view as complete', () => {
    const feature = featureWithManyValidations(20);
    const config = { ...DEFAULT_CONFIG, testIntelligence: { ...DEFAULT_CONFIG.testIntelligence, maxExcerptLinesPerPacket: 30 } };
    const packet = buildEvidencePacket(feature, { registry: registryFixture(feature), readFile: readFileFixture() as never, config });

    const rendered = renderPacketForPrompt(packet);
    assert.match(rendered, /NOTE:.*excerpt budget/);
    assert.match(rendered, /must not be assumed absent/);
  });

  it('says nothing extra in the rendered prompt when nothing was truncated', () => {
    const feature = featureWithManyValidations(2);
    const config = { ...DEFAULT_CONFIG, testIntelligence: { ...DEFAULT_CONFIG.testIntelligence, maxExcerptLinesPerPacket: 1000 } };
    const packet = buildEvidencePacket(feature, { registry: registryFixture(feature), readFile: readFileFixture() as never, config });

    const rendered = renderPacketForPrompt(packet);
    assert.doesNotMatch(rendered, /excerpt budget/);
  });
});
