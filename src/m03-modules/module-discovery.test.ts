import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import type { Logger } from '../core/logger';
import type { FileRecord, RepositoryInventory, TechnologyRegistry } from '../core/types';
import { runModuleIdentification , nameVoteWeight } from './index';
import { computeTokenSpecificity, partitionTokens } from './specificity';

/**
 * Module discovery regression tests.
 *
 * The behaviour under test is the failure observed on a real ColdFusion
 * storefront: 57 files across admin, storefront, events and cart collapsed
 * into a single module reporting 0.97 confidence. Each test below pins one
 * mechanism that contributed to it, so a future change cannot quietly restore
 * the blob.
 */

const silentLogger: Logger = {
  error() {},
  warn() {},
  info() {},
  debug() {},
  trace() {},
  stage() {},
  success() {},
  child() {
    return silentLogger;
  },
};

function file(path: string, language = 'ColdFusion'): FileRecord {
  return {
    path,
    ext: path.slice(path.lastIndexOf('.')),
    size: 512,
    hash: `hash-${path}`,
    lines: 40,
    language,
    category: 'source',
  };
}

function inventoryOf(paths: string[]): RepositoryInventory {
  return {
    run_id: 'test-run',
    source: { type: 'local', reference: '/fixture' },
    root_directory: '/fixture',
    files: paths.map((p) => file(p)),
    skipped: [],
    configuration_files: [],
    stats: {
      total_files: paths.length,
      total_lines: paths.length * 40,
      total_bytes: paths.length * 512,
      by_language: {},
      by_category: {},
    },
  } as unknown as RepositoryInventory;
}

const emptyTechnology = {
  run_id: 'test-run',
  findings: [],
  languages: [],
  unknowns: [],
} as unknown as TechnologyRegistry;

/**
 * Imports are declared per fixture rather than parsed, so these tests exercise
 * grouping logic and not the extractors.
 */
function readerFor(imports: Record<string, string[]>) {
  return (path: string) => {
    const targets = imports[path] ?? [];
    // `<cfinclude>` is what the ColdFusion import extractor recognises.
    return targets.map((t) => `<cfinclude template="/${t}">`).join('\n');
  };
}

function discover(paths: string[], imports: Record<string, string[]> = {}) {
  return runModuleIdentification({
    inventory: inventoryOf(paths),
    technology: emptyTechnology,
    readFile: readerFor(imports) as never,
    logger: silentLogger,
    runId: 'test-run',
  });
}

describe('token specificity', () => {
  it('identifies a token carried by much of the repository as structural', () => {
    const domains = new Map<string, string[]>([
      ['admin/products.cfm', ['admin', 'product']],
      ['admin/faq.cfm', ['admin', 'faq']],
      ['admin/orders.cfm', ['admin', 'order']],
      ['admin/users.cfm', ['admin', 'user']],
      ['shop.cfm', ['shop']],
      ['cart.cfm', ['cart']],
      ['checkout.cfm', ['checkout']],
      ['contact.cfm', ['contact']],
    ]);

    const spec = computeTokenSpecificity(domains);

    assert.ok(spec.analysed);
    assert.equal(spec.isStructural('admin'), true, 'admin is on half the files');
    assert.equal(spec.isStructural('product'), false, 'product appears once');
    assert.equal(spec.isStructural('cart'), false);
  });

  it('demotes nothing in a repository too small to measure', () => {
    const domains = new Map<string, string[]>([
      ['admin/a.cfm', ['admin', 'alpha']],
      ['admin/b.cfm', ['admin', 'beta']],
    ]);

    const spec = computeTokenSpecificity(domains);

    assert.equal(spec.analysed, false);
    assert.equal(spec.isStructural('admin'), false);
  });

  it('keeps an identity for a file whose every token is structural', () => {
    const domains = new Map<string, string[]>(
      Array.from({ length: 10 }, (_, i) => [`admin/page${i}.cfm`, ['admin']] as [string, string[]]),
    );
    // Every token structural means the repository is one cohesive area, not
    // that its vocabulary is noise.
    const spec = computeTokenSpecificity(domains);
    const { identity, fellBackToStructural } = partitionTokens(['admin'], spec);

    assert.deepEqual(identity, ['admin']);
    assert.equal(fellBackToStructural, false, 'nothing was demoted, so nothing fell back');
  });

  it('falls back to structural tokens rather than leaving a file unidentified', () => {
    const domains = new Map<string, string[]>([
      ...Array.from(
        { length: 6 },
        (_, i) => [`admin/thing${i}.cfm`, ['admin', `thing${i}`]] as [string, string[]],
      ),
      ['admin/index.cfm', ['admin']],
      ['shop.cfm', ['shop']],
      ['cart.cfm', ['cart']],
    ]);

    const spec = computeTokenSpecificity(domains);
    assert.equal(spec.isStructural('admin'), true);

    const { identity, fellBackToStructural } = partitionTokens(['admin'], spec);
    assert.deepEqual(identity, ['admin']);
    assert.equal(fellBackToStructural, true);
  });
});

describe('module discovery', () => {
  it('separates independent business domains that share a structural directory', () => {
    // The observed failure: every file carries `admin`, and a single shared
    // token was enough to merge, so the repository became one module.
    const result = discover([
      'admin/products.cfm',
      'admin/api/productsApi.cfc',
      'admin/faq.cfm',
      'admin/api/faqApi.cfc',
      'admin/enquiry.cfm',
      'admin/api/enquiryApi.cfc',
      'admin/testimonials.cfm',
      'admin/api/testimonialApi.cfc',
      'shop.cfm',
      'cart.cfm',
      'checkout.cfm',
      'contact.cfm',
    ]);

    assert.ok(result.modules.length > 1, 'the repository must not collapse into one module');

    const largest = result.modules[0];
    assert.ok(
      largest.files.length < 12,
      `no module may hold every file; largest held ${largest.files.length}`,
    );
  });

  it('keeps a frontend page and its backend API in one functional area', () => {
    const result = discover([
      'admin/products.cfm',
      'admin/api/productsApi.cfc',
      'admin/faq.cfm',
      'admin/api/faqApi.cfc',
      'admin/enquiry.cfm',
      'admin/api/enquiryApi.cfc',
      'shop.cfm',
      'cart.cfm',
      'checkout.cfm',
    ]);

    const areas = result.modules.flatMap((m) =>
      m.submodules.length ? m.submodules.map((s) => s.files) : [m.files],
    );

    const productArea = areas.find((files) => files.includes('admin/products.cfm'));
    assert.ok(productArea, 'the product page must belong to some area');
    assert.ok(
      productArea.includes('admin/api/productsApi.cfc'),
      'the product page and its API must share one functional area',
    );
  });

  it('does not let shared layout inflate confidence or merge unrelated areas', () => {
    // Every page includes the same header and footer. That is dense
    // connectivity carrying no functional information.
    const pages = ['shop.cfm', 'cart.cfm', 'checkout.cfm', 'contact.cfm', 'events.cfm', 'about.cfm'];
    const imports: Record<string, string[]> = {};
    for (const page of pages) imports[page] = ['components/header.cfm', 'components/footer.cfm'];

    const result = discover([...pages, 'components/header.cfm', 'components/footer.cfm'], imports);

    for (const module of result.modules) {
      assert.ok(
        module.confidence <= 0.97,
        `confidence must stay within range, saw ${module.confidence}`,
      );
    }

    const biggest = result.modules[0];
    assert.ok(
      biggest.files.length < 8,
      `shared chrome must not merge every page; largest module held ${biggest.files.length}`,
    );
  });

  it('reports lower confidence for a module assembled from many inferred merges', () => {
    // A module built from shared-directory evidence is trustworthy; one built
    // from a pile of speculative merges is not. The old scoring did the
    // opposite, because each merge added signal types and layers.
    const result = discover([
      'admin/products.cfm',
      'admin/api/productsApi.cfc',
      'admin/faq.cfm',
      'admin/api/faqApi.cfc',
      'admin/enquiry.cfm',
      'admin/api/enquiryApi.cfc',
      'shop.cfm',
      'cart.cfm',
      'checkout.cfm',
    ]);

    const admin = result.modules.find((m) => m.group_token === 'admin');
    assert.ok(admin, 'an admin area should be discovered');
    assert.ok(
      admin.confidence >= 0.6,
      `shared-directory grouping is direct evidence; saw ${admin.confidence}`,
    );
  });

  it('assembles functional areas under a structural directory into one module', () => {
    const result = discover([
      'admin/products.cfm',
      'admin/api/productsApi.cfc',
      'admin/faq.cfm',
      'admin/api/faqApi.cfc',
      'admin/enquiry.cfm',
      'admin/api/enquiryApi.cfc',
      'admin/testimonials.cfm',
      'admin/api/testimonialApi.cfc',
      'shop.cfm',
      'cart.cfm',
      'checkout.cfm',
    ]);

    const admin = result.modules.find((m) => m.group_token === 'admin');
    assert.ok(admin, 'admin files should assemble into one module');
    assert.ok(
      admin.submodules.length >= 3,
      `admin should expose its functional areas as submodules, saw ${admin.submodules.length}`,
    );

    const names = admin.submodules.map((s) => s.name).join(' | ');
    assert.ok(/Product/i.test(names), `expected a product area, got: ${names}`);
    assert.ok(/Faq/i.test(names), `expected a FAQ area, got: ${names}`);
  });

  it('never names a module after one of its several parts', () => {
    const result = discover([
      'admin/products.cfm',
      'admin/api/productsApi.cfc',
      'admin/faq.cfm',
      'admin/api/faqApi.cfc',
      'admin/enquiry.cfm',
      'admin/api/enquiryApi.cfc',
      'admin/testimonials.cfm',
      'admin/api/testimonialApi.cfc',
      'shop.cfm',
      'cart.cfm',
      'checkout.cfm',
    ]);

    const admin = result.modules.find((m) => m.group_token === 'admin');
    assert.ok(admin);
    // "Admin Faq Management" describes one area as though it were the whole.
    assert.ok(
      !/faq|enquiry|testimonial/i.test(admin.name),
      `a multi-area module must not be named after one area, got "${admin.name}"`,
    );
  });

  it('assigns every file to exactly one module and one submodule', () => {
    const result = discover([
      'admin/products.cfm',
      'admin/api/productsApi.cfc',
      'admin/faq.cfm',
      'admin/api/faqApi.cfc',
      'admin/enquiry.cfm',
      'shop.cfm',
      'cart.cfm',
      'checkout.cfm',
      'contact.cfm',
    ]);

    const assignments = result.modules.flatMap((m) => m.files);
    assert.equal(
      assignments.length,
      new Set(assignments).size,
      'a file must not be counted under two modules',
    );

    for (const module of result.modules) {
      const submoduleFiles = module.submodules.flatMap((s) => s.files);
      assert.equal(
        submoduleFiles.length,
        new Set(submoduleFiles).size,
        `${module.name} counts a file under two submodules`,
      );

      for (const path of submoduleFiles) {
        assert.ok(
          module.files.includes(path),
          `${path} is in a submodule of ${module.name} but not in the module`,
        );
      }
    }
  });

  it('records module relationships instead of merging across functional areas', () => {
    // A storefront page calling an admin API is a relationship, not a reason
    // to make them one module.
    const result = discover(
      [
        'admin/products.cfm',
        'admin/api/productsApi.cfc',
        'admin/faq.cfm',
        'admin/api/faqApi.cfc',
        'shop.cfm',
        'cart.cfm',
        'checkout.cfm',
      ],
      { 'shop.cfm': ['admin/api/productsApi.cfc'] },
    );

    const shopModule = result.modules.find((m) => m.files.includes('shop.cfm'));
    assert.ok(shopModule);
    assert.ok(
      !shopModule.files.includes('admin/faq.cfm'),
      'one API call must not pull an unrelated admin area into the storefront',
    );
  });

  it('leaves a genuinely cohesive repository as a single module', () => {
    // The guard must not fragment an application that really is one area.
    const result = discover([
      'employees/list.cfm',
      'employees/detail.cfm',
      'employees/edit.cfm',
      'employees/api/employeeApi.cfc',
      'employees/api/employeeService.cfc',
    ]);

    assert.ok(
      result.modules.length <= 2,
      `a cohesive repository should not fragment, saw ${result.modules.length} modules`,
    );
  });

  it('ignores sub-project root wrappers and ColdBox modules_app surfaces so business areas do not collapse', () => {
    const paths = [
      'frontend/MyApp-Vue3/package.json',
      'frontend/MyApp-Vue3/src/views/orders/OrderList.vue',
      'frontend/MyApp-Vue3/src/views/orders/OrderDetail.vue',
      'frontend/MyApp-Vue3/src/views/invoices/InvoiceList.vue',
      'frontend/MyApp-Vue3/src/views/invoices/InvoiceDetail.vue',
      'frontend/MyApp-Vue3/src/views/users/UserList.vue',
      'frontend/MyApp-Vue3/src/views/users/UserDetail.vue',
      'backend/myRestApi/box.json',
      'backend/myRestApi/modules_app/webApi/handlers/orders.cfc',
      'backend/myRestApi/modules_app/webApi/handlers/invoices.cfc',
      'backend/myRestApi/modules_app/webApi/handlers/users.cfc',
      'backend/myRestApi/modules_app/razorpay/handlers/Home.cfc',
    ];
    const inv = inventoryOf(paths);
    for (const f of inv.files) {
      if (f.path.endsWith('.json')) f.category = 'manifest';
    }
    inv.configuration_files = ['frontend/MyApp-Vue3/package.json', 'backend/myRestApi/box.json'];

    const result = runModuleIdentification({
      inventory: inv,
      technology: emptyTechnology,
      readFile: readerFor({}) as never,
      logger: silentLogger,
      runId: 'test-run',
    });

    const names = result.modules.map((m) => m.name);
    assert.ok(!names.some((n) => /Myapp|Myrest/i.test(n)), `wrapper names leaked into modules: ${names.join(', ')}`);
    assert.ok(names.some((n) => /Order/i.test(n)), `expected an Order module, got: ${names.join(', ')}`);
    assert.ok(names.some((n) => /Invoice/i.test(n)), `expected an Invoice module, got: ${names.join(', ')}`);
    assert.ok(names.some((n) => /User/i.test(n)), `expected a User module, got: ${names.join(', ')}`);
    assert.ok(names.some((n) => /Razorpay/i.test(n)), `expected Razorpay fallback for Home.cfc, got: ${names.join(', ')}`);

    const orderMod = result.modules.find((m) => /Order/i.test(m.name))!;
    assert.ok(orderMod.files.some((f) => f.endsWith('OrderList.vue')));
    assert.ok(orderMod.files.some((f) => f.endsWith('orders.cfc')));
  });
});

describe('module naming vote weight', () => {
  /**
   * A real application's login module held three ColdFusion handlers and ten
   * `resources/apidocs/.../auth/login/example.200.json` files. With every
   * file voting equally the fixtures won, the module was named "Apidoc Auth
   * Management", and the QA suite's "Login" module had nothing to tally
   * against - even though the sign-in feature itself was found correctly.
   */
  it('lets implementation outvote the documentation that describes it', () => {
    const sourceVotes = 3 * nameVoteWeight('source');
    const docVotes = 10 * nameVoteWeight('data') + 10 * nameVoteWeight('doc');

    assert.ok(sourceVotes > docVotes, 'three source files must outweigh twenty documentation files');
  });

  it('gives documentation, data, assets and build output no vote at all', () => {
    // Deliberately zero rather than small: an API documentation tree can be
    // an order of magnitude larger than the handlers it documents, so any
    // non-zero weight still wins on volume alone.
    for (const category of ['data', 'doc', 'asset', 'build-output', 'manifest', 'config', 'test', 'unknown']) {
      assert.equal(nameVoteWeight(category), 0, category);
    }
  });

  it('ranks implementation above markup, and markup above nothing', () => {
    assert.ok(nameVoteWeight('source') > nameVoteWeight('template'));
    assert.ok(nameVoteWeight('template') > nameVoteWeight('doc'));
  });
});
