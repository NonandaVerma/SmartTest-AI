import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import type { ApiCall, FileAnalysis, RouteDefinition } from '../core/types';
import { normalizeCfcRemoteCall } from './extractor';
import { bindApiCallsToRoutes } from './flows';
import { ColdFusionExtractor } from './extractors/coldfusion';
import { MarkupExtractor } from './extractors/markup';

/**
 * Regression tests for the confirmed §16.5 defect: on a real 57-file CFML
 * repository, 43 of 43 frontend-to-backend API bindings were
 * `unresolved-internal`, and every feature touching the backend reported
 * `backend: unavailable` as a consequence.
 *
 * The root cause was not ColdBox's convention-based routing (the framework
 * the original investigation assumed was the blocker) - the application does
 * not use ColdBox handlers at all. It uses plain Adobe/Lucee CFC remoting:
 * `remote function foo()` in `thing.cfc`, called from the browser as
 * `thing.cfc?method=foo`. Two independent gaps combined to make this
 * unresolvable: `remote` access level was never extracted as a route at all,
 * and `normalizeUrlTemplate` discards the query string - which is exactly
 * the part of the URL that distinguishes one CFC method from another, so
 * even a correctly-extracted route would have collapsed every method on a
 * component into one indistinguishable template.
 */

function evidence() {
  return { evidence_id: 'EV1', file: 'f.cfc', type: 'ast-node', confidence: 0.9, verification: 'verified' } as never;
}

function route(path: string, method: RouteDefinition['method'] = 'UNKNOWN'): RouteDefinition {
  return {
    route_id: `RT_${path}`,
    path,
    method,
    handler_symbol: 'someMethod',
    framework: 'CFC remoting',
    dynamic: false,
    requires_auth: 'unknown',
    evidence: evidence(),
  };
}

function call(url: string, method: ApiCall['method'] = 'POST'): ApiCall {
  return {
    call_id: `CALL_${url}`,
    url,
    method,
    mechanism: 'jquery-ajax',
    dynamic: false,
    evidence: evidence(),
  } as unknown as ApiCall;
}

function analysisWith(overrides: Partial<FileAnalysis>): FileAnalysis {
  return {
    file: 'page.cfm',
    language: 'ColdFusion',
    extractor: 'coldfusion',
    status: 'ok',
    ui_elements: [],
    functions: [],
    classes: [],
    routes: [],
    api_calls: [],
    event_handlers: [],
    validations: [],
    db_operations: [],
    auth_checks: [],
    imports: [],
    navigation: [],
    diagnostics: [],
    ...overrides,
  };
}

describe('CFC remoting URL normalisation', () => {
  it('derives the same key from a route path and a call URL that share only filename + method', () => {
    const fromRoute = normalizeCfcRemoteCall('productsApi.cfc?method=viewProducts');
    const fromCall = normalizeCfcRemoteCall('admin/api/productsApi.cfc?method=viewProducts');
    assert.equal(fromRoute, fromCall, 'directory differences between the component and the caller must not matter');
  });

  it('distinguishes two different methods on the same component', () => {
    const view = normalizeCfcRemoteCall('api/productsApi.cfc?method=viewProducts');
    const del = normalizeCfcRemoteCall('api/productsApi.cfc?method=deleteProducts');
    assert.notEqual(view, del, 'the query string is the routing key here, not noise to discard');
  });

  it('tolerates a trailing slash before the query string, as seen in the real application', () => {
    const withSlash = normalizeCfcRemoteCall('api/productsApi.cfc/?method=addProduct');
    const withoutSlash = normalizeCfcRemoteCall('api/productsApi.cfc?method=addProduct');
    assert.equal(withSlash, withoutSlash);
  });

  it('does not misfire on an ordinary REST URL with an unrelated query string', () => {
    assert.equal(normalizeCfcRemoteCall('/api/employees?id=5'), undefined);
  });
});

describe('CFC remoting route binding', () => {
  it('resolves a call to its route by filename and method, ignoring directory differences', () => {
    const backend = analysisWith({
      file: 'admin/api/productsApi.cfc',
      routes: [route('productsApi.cfc?method=viewProducts')],
    });
    const frontend = analysisWith({
      file: 'admin/products.cfm',
      api_calls: [call('api/productsApi.cfc?method=viewProducts')],
    });

    const bindings = bindApiCallsToRoutes({
      analyses: [backend, frontend],
      layerOf: () => 'unknown',
      languageOf: () => 'ColdFusion',
      maxDepth: 5,
    });

    const resolved = bindings.find((b) => b.call.url.includes('viewProducts'));
    assert.equal(resolved?.resolution, 'resolved');
    assert.equal(resolved?.route?.handler_symbol, 'someMethod');
  });

  it('does not confuse two different methods on the same component with each other', () => {
    const backend = analysisWith({
      file: 'admin/api/productsApi.cfc',
      routes: [route('productsApi.cfc?method=viewProducts'), route('productsApi.cfc?method=deleteProducts')],
    });
    const frontend = analysisWith({
      file: 'admin/products.cfm',
      api_calls: [call('api/productsApi.cfc?method=deleteProducts')],
    });

    const bindings = bindApiCallsToRoutes({
      analyses: [backend, frontend],
      layerOf: () => 'unknown',
      languageOf: () => 'ColdFusion',
      maxDepth: 5,
    });

    // Both routes exist; the binding must pick the one actually named by the
    // query string, not just any route on the same file.
    const resolved = bindings[0];
    assert.equal(resolved.resolution, 'resolved');
    assert.ok(resolved.route?.path.includes('deleteProducts'));
  });

  it('reports unresolved-internal, not a false match, when no route declares the requested method', () => {
    const backend = analysisWith({
      file: 'admin/api/productsApi.cfc',
      routes: [route('productsApi.cfc?method=viewProducts')],
    });
    const frontend = analysisWith({
      file: 'admin/products.cfm',
      api_calls: [call('api/productsApi.cfc?method=aMethodThatDoesNotExist')],
    });

    const bindings = bindApiCallsToRoutes({
      analyses: [backend, frontend],
      layerOf: () => 'unknown',
      languageOf: () => 'ColdFusion',
      maxDepth: 5,
    });

    assert.equal(bindings[0].resolution, 'unresolved-internal');
  });

  it('never binds a dynamic variable placeholder like #Aurl# to a wildcard route /:anything', () => {
    const backend = analysisWith({
      file: 'config/Router.cfc',
      routes: [route('/:anything', 'GET')],
    });
    const frontend = analysisWith({
      file: 'handlers/dashboard.cfc',
      api_calls: [{ ...call('#Aurl#', 'POST'), dynamic: true }],
    });

    const bindings = bindApiCallsToRoutes({
      analyses: [backend, frontend],
      layerOf: () => 'unknown',
      languageOf: () => 'ColdFusion',
      maxDepth: 5,
    });

    assert.equal(bindings[0].resolution, 'unresolved-internal');
  });

  it('ignores bare CFML variable expressions in cfhttp while preserving real URLs', () => {
    const extractor = new ColdFusionExtractor();
    const out = extractor.extract({
      file: { path: 'models/templateService.cfc', ext: '.cfc', size: 100, hash: 'h', lines: 10, language: 'ColdFusion', category: 'source' },
      content: [
        'component {',
        '  function run() {',
        '    cfhttp(url=apiUrl, method="POST");',
        '    cfhttp(url=getTemplateAsArray[1].template_catalog, method="GET");',
        '    cfhttp(url="https://api.example.com/v1/orders", method="POST");',
        '  }',
        '}',
      ].join('\n'),
    } as never);

    assert.equal(out.api_calls.length, 1);
    assert.equal(out.api_calls[0].url, 'https://api.example.com/v1/orders');
  });

  it('resolves static ColdBox event.buildLink form actions and ignores dynamic CFML expressions', () => {
    const extractor = new MarkupExtractor();
    const out = extractor.extract({
      file: { path: 'views/orderForm.cfm', ext: '.cfm', size: 100, hash: 'h', lines: 10, language: 'ColdFusion', category: 'template' },
      content: [
        '<form action="#event.buildLink(\'orders.save\')#" method="post"><input name="title"></form>',
        '<form action="#event.buildLink(to: event.getCurrentRoutedURL())#" method="post"></form>',
      ].join('\n'),
    } as never);

    assert.equal(out.api_calls.length, 1);
    assert.equal(out.api_calls[0].url, '/orders/save');
  });
});
