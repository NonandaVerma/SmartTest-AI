import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { DEFAULT_CONFIG } from '../../core/config';
import type { Logger } from '../../core/logger';
import type { FileRecord } from '../../core/types';
import { componentControlKind, constructsForLanguage, MarkupExtractor } from './markup';

/**
 * Two confirmed defects, both measured on a real Vue application whose login
 * page yielded four UI elements - an image and three links - while BOTH of
 * its actual input fields were invisible. No feature formed from the page,
 * and the Vuelidate rules declared for those fields had nothing to attach
 * to, so not one "submit with an empty field" test could be generated.
 *
 *  1. Component libraries do not emit `<input>`. CoreUI writes
 *     `<CFormInput>`, Element `<el-input>`, Vuetify `<v-text-field>`,
 *     PrimeVue `<InputText>`. An exact tag lookup saw none of them.
 *
 *  2. Every template family's strip rules ran over every file. The
 *     ColdFusion rule `<cf[a-z]+ ... />` matches the "CF" in `<CFormInput />`
 *     case-insensitively, so CoreUI's whole `CForm*` family was deleted
 *     before the HTML was even parsed.
 */

const silentLogger: Logger = {
  error() {}, warn() {}, info() {}, debug() {}, trace() {}, stage() {}, success() {},
  child() { return silentLogger; },
};

function extract(content: string, language = 'Vue', ext = '.vue') {
  const file = { path: `Page${ext}`, ext, language, category: 'source', size: 0, hash: 'h', lines: 0 } as FileRecord;
  return new MarkupExtractor().extract({
    file,
    content,
    knownFiles: new Set<string>(),
    config: DEFAULT_CONFIG,
    logger: silentLogger,
  });
}

describe('componentControlKind', () => {
  it('recognises controls across the major component libraries', () => {
    const expected: Array<[string, string]> = [
      ['CFormInput', 'input'],       // CoreUI
      ['CFormSelect', 'select'],
      ['CFormTextarea', 'textarea'],
      ['CFormCheck', 'checkbox'],
      ['CButton', 'button'],
      ['CForm', 'form'],
      ['el-input', 'input'],         // Element Plus
      ['v-text-field', 'input'],     // Vuetify
      ['q-btn', 'button'],           // Quasar
      ['a-checkbox', 'checkbox'],    // Ant Design
      ['InputText', 'input'],        // PrimeVue
      ['InputNumber', 'input'],
      ['Dropdown', 'select'],
    ];

    for (const [tag, kind] of expected) {
      assert.equal(componentControlKind(tag), kind, tag);
    }
  });

  it('splits adjacent capitals, or a library\'s commonest controls are missed', () => {
    // `CButton` has no lower->upper boundary. Splitting only on that rule
    // left it a single word and returned nothing.
    assert.equal(componentControlKind('CButton'), 'button');
    assert.equal(componentControlKind('CForm'), 'form');
  });

  it('does not mistake a layout wrapper for a control', () => {
    // Each of these CONTAINS a control word. A substring match would turn
    // every input group on the page into a phantom input field.
    for (const tag of ['CFormFeedback', 'CInputGroup', 'CInputGroupText', 'InputGroup', 'input-group', 'form-group']) {
      assert.equal(componentControlKind(tag), undefined, tag);
    }
  });

  it('claims nothing for ordinary layout components', () => {
    for (const tag of ['CRow', 'CContainer', 'CCard', 'div']) {
      assert.equal(componentControlKind(tag), undefined, tag);
    }
  });
});

describe('constructsForLanguage', () => {
  it('never applies ColdFusion tag-stripping to a single-file component', () => {
    const vue = constructsForLanguage('Vue');
    const strips = (source: string) => vue.some((c) => c.pattern.source === source);

    assert.ok(!strips('<cf[a-z]+\\b[^>]*\\/>'), 'the rule that deleted <CFormInput /> must not run on Vue');
  });

  it('still applies ColdFusion stripping to ColdFusion', () => {
    const cfml = constructsForLanguage('ColdFusion');
    assert.ok(cfml.some((c) => /cfoutput/.test(c.pattern.source)));
  });

  it('gives an unrecognised language the generic set, never the tag-stripping families', () => {
    const unknown = constructsForLanguage('SomeNewTemplateLang');
    assert.ok(unknown.length > 0);
    assert.ok(!unknown.some((c) => /<cf\[a-z\]/.test(c.pattern.source)));
  });
});

describe('markup extraction end to end', () => {
  it('finds the fields of a CoreUI form — the exact case that produced zero inputs', () => {
    const login = `
      <template>
        <CForm>
          <CInputGroup>
            <CInputGroupText><i class="fa fa-user"></i></CInputGroupText>
            <CFormInput id="input1UserName" type="text" placeholder="Email" />
            <CFormFeedback invalid>This is a required field</CFormFeedback>
          </CInputGroup>
          <CInputGroup>
            <CFormInput id="input1Password" type="password" placeholder="Password" />
          </CInputGroup>
          <CButton type="submit">Login</CButton>
        </CForm>
      </template>`;

    const analysis = extract(login);
    const inputs = analysis.ui_elements.filter((e) => e.kind === 'input');

    assert.equal(inputs.length, 2, 'both fields must be found');
    assert.ok(inputs.some((e) => e.dom_id === 'input1UserName'));
    assert.ok(inputs.some((e) => e.dom_id === 'input1Password'));

    // The wrappers must not have become controls.
    assert.ok(!analysis.ui_elements.some((e) => e.evidence.note?.includes('cinputgroup')));
  });

  it('leaves a real ColdFusion template stripped as before', () => {
    const cfm = `
      <cfoutput>
        <form><input name="employeeName" type="text" /></form>
      </cfoutput>`;

    const analysis = extract(cfm, 'ColdFusion', '.cfm');
    assert.ok(analysis.ui_elements.some((e) => e.name === 'employeeName'));
  });

  it('recognises Vue, Angular and Svelte event bindings as handlers', () => {
    const markup = `
      <template>
        <button @click="save">Vue</button>
        <button v-on:click="update">Vue long</button>
        <button (click)="remove()">Angular</button>
        <button on:click={close}>Svelte</button>
      </template>`;

    const handlers = extract(markup).ui_elements.flatMap((e) => e.handlers.map((h) => h.symbol));
    for (const symbol of ['save', 'update', 'remove', 'close']) {
      assert.ok(handlers.includes(symbol), `${symbol} must be bound`);
    }
  });
});
