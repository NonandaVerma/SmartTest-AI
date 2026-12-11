import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import type { Feature, FunctionalityRegistry, SourceEvidence } from '../core/types';
import { reasonForInferredBackendRoute, reasonForUnresolvedBackend } from './reasons';

/**
 * Master Prompt 2, Workstream A §4.3: "Never present an inferred handler as
 * fully verified. Record unresolved links as explicit evidence gaps."
 *
 * The gap these pin: a binding resolved through a framework naming/folder
 * convention reports `resolution: 'resolved'`, identical to one resolved
 * from a declared route. `reasonForUnresolvedBackend` fires only on
 * `resolution !== 'resolved'`, so a guessed handler produced no signal at
 * all and reached a reviewer looking exactly as solid as a declared one.
 *
 * Nothing here names a framework: the distinction is read from the route's
 * own `SourceEvidence` (`type: 'convention'` / `verification: 'inferred'`),
 * which every extractor already sets, so any convention-routed stack in any
 * language is covered by the same code.
 */

type RegistryApiBinding = FunctionalityRegistry['api_bindings'][number];

function evidence(overrides: Partial<SourceEvidence> = {}): SourceEvidence {
  return {
    evidence_id: 'EV_ROUTE',
    file: 'handlers/Orders.cfc',
    type: 'ast-node',
    confidence: 0.9,
    verification: 'verified',
    line_start: 12,
    ...overrides,
  } as SourceEvidence;
}

function featureCalling(url: string): Feature {
  return {
    feature_id: 'FEAT_ONE',
    name: 'Create Order',
    module_id: 'MOD_ONE',
    implementation: {
      api_calls: [{ method: 'POST', url, dynamic: false, evidence: evidence({ evidence_id: 'EV_CALL' }) }],
      entry_points: [],
      routes: [],
      frontend_components: [],
      event_handlers: [],
      backend_controllers: [],
      backend_functions: [],
      services: [],
      database_entities: [],
    },
    source_evidence: [],
  } as unknown as Feature;
}

function binding(overrides: Partial<RegistryApiBinding> = {}): RegistryApiBinding {
  return {
    binding_id: 'BIND_1',
    call: { method: 'POST', url: '/api/orders', dynamic: false, evidence: evidence({ evidence_id: 'EV_CALL' }) },
    route: {
      route_id: 'RT_1',
      path: '/api/orders',
      method: 'POST',
      handler_symbol: 'create',
      controller: 'Orders',
      framework: 'ColdBox convention',
      dynamic: false,
      evidence: evidence({ type: 'convention', verification: 'inferred', confidence: 0.55 }),
    },
    resolution: 'resolved',
    cross_technology: false,
  } as unknown as RegistryApiBinding;
}

describe('reasonForInferredBackendRoute', () => {
  it('flags a handler matched only by framework convention, even though the binding reports "resolved"', () => {
    const feature = featureCalling('/api/orders');
    const reason = reasonForInferredBackendRoute(feature, [binding()]);

    assert.ok(reason, 'a convention-guessed handler must not pass silently');
    assert.equal(reason!.code, 'BACKEND_ROUTE_INFERRED');
    assert.match(reason!.detail, /convention/i);
    // It must name the handler it guessed, so a reviewer knows what to check.
    assert.match(reason!.detail, /create\(\)/);
  });

  it('stays silent when the route was declared rather than inferred', () => {
    const feature = featureCalling('/api/orders');
    const declared = binding();
    declared.route!.evidence = evidence({ type: 'ast-node', verification: 'verified' });

    assert.equal(reasonForInferredBackendRoute(feature, [declared]), undefined);
  });

  it('treats verification "inferred" as sufficient on its own, whatever the evidence type', () => {
    const feature = featureCalling('/api/orders');
    const inferred = binding();
    inferred.route!.evidence = evidence({ type: 'text-match', verification: 'inferred' });

    assert.ok(reasonForInferredBackendRoute(feature, [inferred]));
  });

  it('stays silent for a request this feature does not actually issue', () => {
    const feature = featureCalling('/api/customers');
    assert.equal(reasonForInferredBackendRoute(feature, [binding()]), undefined);
  });

  it('stays silent for a feature that issues no requests at all', () => {
    const feature = featureCalling('/api/orders');
    feature.implementation.api_calls = [];

    assert.equal(reasonForInferredBackendRoute(feature, [binding()]), undefined);
  });

  it('remains distinct from the unresolved-backend reason — the two never both fire for one binding', () => {
    const feature = featureCalling('/api/orders');
    const conventionBinding = binding();

    const inferred = reasonForInferredBackendRoute(feature, [conventionBinding]);
    const unresolved = reasonForUnresolvedBackend(feature, [conventionBinding]);

    // "guessed which handler" and "found no handler" are different findings
    // needing different investigation; conflating them is the defect.
    assert.ok(inferred);
    assert.equal(unresolved, undefined, 'a resolved binding must not also be reported as unresolved');
  });

  it('leaves a genuinely unresolved binding to the unresolved-backend reason alone', () => {
    const feature = featureCalling('/api/orders');
    const orphan = binding();
    orphan.resolution = 'unresolved-internal';
    delete (orphan as { route?: unknown }).route;

    assert.equal(reasonForInferredBackendRoute(feature, [orphan]), undefined);
    assert.ok(reasonForUnresolvedBackend(feature, [orphan]));
  });

  it('is entirely generic: the same logic fires for a different framework and domain', () => {
    const feature = featureCalling('/api/invoices');
    const railsish = binding();
    railsish.call = { method: 'POST', url: '/api/invoices', dynamic: false, evidence: evidence() } as never;
    railsish.route!.path = '/api/invoices';
    railsish.route!.framework = 'Rails resource convention';
    railsish.route!.handler_symbol = 'InvoicesController#create';

    const reason = reasonForInferredBackendRoute(feature, [railsish]);
    assert.ok(reason);
    assert.match(reason!.detail, /Rails resource convention/);
  });
});
