import { makeEvidence } from '../core/evidence';
import type { LocatorHint, SourceEvidence, UIElement, UIElementKind } from '../core/types';

/**
 * Playwright locator derivation.
 *
 * This is the hinge between code analysis and usable tests. Playwright's own
 * guidance orders locators by how resilient they are to markup churn, and that
 * ordering is encoded in `preference` here:
 *
 *   0  getByTestId      - explicit contract with the test suite
 *   1  getByRole + name - semantic and accessible; survives restyling
 *   2  getByLabel       - stable for form controls
 *   3  getByPlaceholder - stable but user-visible text can change
 *   4  getByText        - brittle for anything but static copy
 *   5  [name="…"]       - stable in server-rendered forms
 *   6  #id              - stable until someone renames it
 *   7  css              - last resort
 *
 * Module 08 emits the lowest-preference hint available, and Module 09 refuses
 * any locator that is not backed by one of these hints.
 */

/** Attribute names commonly used as test ids across frameworks. */
export const TEST_ID_ATTRIBUTES = [
  'data-testid',
  'data-test-id',
  'data-test',
  'data-cy',
  'data-qa',
  'data-automation-id',
  'testid',
];

/** Maps an element kind + input type to the ARIA role Playwright would match. */
export function inferRole(kind: UIElementKind, inputType?: string, attributes?: Record<string, string>): string | undefined {
  const explicit = attributes?.role;
  if (explicit) return explicit;

  switch (kind) {
    case 'button':
      return 'button';
    case 'link':
      return 'link';
    case 'checkbox':
      return 'checkbox';
    case 'radio':
      return 'radio';
    case 'select':
      return 'combobox';
    case 'textarea':
      return 'textbox';
    case 'table':
      return 'table';
    case 'heading':
      return 'heading';
    case 'form':
      return 'form';
    case 'dialog':
      return 'dialog';
    case 'nav':
      return 'navigation';
    case 'list':
      return 'list';
    case 'image':
      return 'img';
    case 'input':
      switch ((inputType ?? 'text').toLowerCase()) {
        case 'checkbox':
          return 'checkbox';
        case 'radio':
          return 'radio';
        case 'submit':
        case 'button':
        case 'reset':
          return 'button';
        case 'search':
          return 'searchbox';
        case 'number':
          return 'spinbutton';
        case 'range':
          return 'slider';
        case 'hidden':
          return undefined;
        // email/tel/url/password all expose as textbox, except password which
        // has no implicit role - Playwright users reach those via label.
        case 'password':
          return undefined;
        default:
          return 'textbox';
      }
    default:
      return undefined;
  }
}

export interface LocatorSourceAttributes {
  testId?: string;
  domId?: string;
  name?: string;
  label?: string;
  placeholder?: string;
  text?: string;
  altText?: string;
  title?: string;
  role?: string;
  className?: string;
  /** Element tag, used to build a CSS fallback. */
  tag?: string;
}

/**
 * Build the ordered locator hints for an element.
 * Every hint carries the evidence that justifies it, so Module 09 can verify a
 * generated selector actually appears in source rather than trusting the model.
 */
export function buildLocatorHints(
  attributes: LocatorSourceAttributes,
  kind: UIElementKind,
  inputType: string | undefined,
  evidenceBase: { file: string; symbol?: string; line_start?: number; line_end?: number; snippet?: string },
): LocatorHint[] {
  const hints: LocatorHint[] = [];

  const evidenceFor = (note: string): SourceEvidence =>
    makeEvidence({ ...evidenceBase, type: 'ast-node', confidence: 0.95, note });

  if (attributes.testId) {
    hints.push({
      strategy: 'test-id',
      value: attributes.testId,
      preference: 0,
      evidence: evidenceFor(`test id attribute "${attributes.testId}"`),
    });
  }

  const role = attributes.role ?? inferRole(kind, inputType);
  // A role locator is only useful with an accessible name; role alone matches
  // every button on the page.
  const accessibleName = attributes.label ?? attributes.text ?? attributes.altText ?? attributes.title;
  if (role && accessibleName) {
    hints.push({
      strategy: 'role',
      value: role,
      name: accessibleName.trim(),
      preference: 1,
      evidence: evidenceFor(`role "${role}" with accessible name "${accessibleName.trim()}"`),
    });
  }

  if (attributes.label) {
    hints.push({
      strategy: 'label',
      value: attributes.label.trim(),
      preference: 2,
      evidence: evidenceFor(`associated label "${attributes.label.trim()}"`),
    });
  }

  if (attributes.placeholder) {
    hints.push({
      strategy: 'placeholder',
      value: attributes.placeholder,
      preference: 3,
      evidence: evidenceFor(`placeholder "${attributes.placeholder}"`),
    });
  }

  if (attributes.altText && kind === 'image') {
    hints.push({
      strategy: 'alt-text',
      value: attributes.altText,
      preference: 3,
      evidence: evidenceFor(`alt text "${attributes.altText}"`),
    });
  }

  // Static visible text is a reasonable handle for buttons and links only.
  if (attributes.text && (kind === 'button' || kind === 'link') && !attributes.testId) {
    hints.push({
      strategy: 'text',
      value: attributes.text.trim(),
      preference: 4,
      evidence: evidenceFor(`visible text "${attributes.text.trim()}"`),
    });
  }

  if (attributes.name) {
    hints.push({
      strategy: 'attribute',
      value: `[name="${attributes.name}"]`,
      preference: 5,
      evidence: evidenceFor(`name attribute "${attributes.name}"`),
    });
  }

  if (attributes.domId) {
    hints.push({
      strategy: 'id',
      value: `#${cssEscape(attributes.domId)}`,
      preference: 6,
      evidence: evidenceFor(`id attribute "${attributes.domId}"`),
    });
  }

  // A class-based CSS selector is the weakest option and is only offered when
  // nothing else exists, because class names are styling, not contract.
  if (!hints.length && attributes.className && attributes.tag) {
    const firstClass = attributes.className.trim().split(/\s+/)[0];
    if (firstClass && !/^(?:[a-z]+-)?\w{6,}$/.test(firstClass)) {
      hints.push({
        strategy: 'css',
        value: `${attributes.tag}.${cssEscape(firstClass)}`,
        preference: 7,
        evidence: evidenceFor(`css class "${firstClass}" (weak: class names are styling, not contract)`),
      });
    }
  }

  return hints.sort((a, b) => a.preference - b.preference);
}

/** The locator Module 08 should actually emit for an element. */
export function preferredLocator(element: UIElement): LocatorHint | null {
  return element.locator_hints[0] ?? null;
}

/** Render a locator hint as Playwright source. */
export function renderLocator(hint: LocatorHint): string {
  switch (hint.strategy) {
    case 'test-id':
      return `page.getByTestId(${quote(hint.value)})`;
    case 'role':
      return hint.name
        ? `page.getByRole(${quote(hint.value)}, { name: ${quote(hint.name)} })`
        : `page.getByRole(${quote(hint.value)})`;
    case 'label':
      return `page.getByLabel(${quote(hint.value)})`;
    case 'placeholder':
      return `page.getByPlaceholder(${quote(hint.value)})`;
    case 'text':
      return `page.getByText(${quote(hint.value)})`;
    case 'alt-text':
      return `page.getByAltText(${quote(hint.value)})`;
    case 'title':
      return `page.getByTitle(${quote(hint.value)})`;
    case 'attribute':
    case 'css':
    case 'id':
      return `page.locator(${quote(hint.value)})`;
    default:
      return `page.locator(${quote(hint.value)})`;
  }
}

/** A short human label for reports, e.g. `getByRole('button', 'Save')`. */
export function describeLocator(hint: LocatorHint): string {
  if (hint.strategy === 'role' && hint.name) return `role=${hint.value}[name="${hint.name}"]`;
  return `${hint.strategy}=${hint.value}`;
}

export function quote(value: string): string {
  // Single quotes match Playwright's documented style; escape as needed.
  const escaped = value.replace(/\\/g, '\\\\').replace(/'/g, "\\'").replace(/\n/g, '\\n');
  return `'${escaped}'`;
}

function cssEscape(value: string): string {
  return value.replace(/([!"#$%&'()*+,./:;<=>?@[\\\]^`{|}~])/g, '\\$1');
}

/**
 * Heuristic association of a label to a control when the markup does not use
 * `for`/`id`. Falls back through the patterns real forms actually use.
 */
export function deriveLabel(
  explicitLabel: string | undefined,
  ariaLabel: string | undefined,
  name: string | undefined,
  placeholder: string | undefined,
): string | undefined {
  if (explicitLabel) return explicitLabel.trim();
  if (ariaLabel) return ariaLabel.trim();
  if (placeholder) return placeholder.trim();

  // `employeeName` -> `Employee Name`. Marked as derived, never as verified
  // label text, because the real UI label may differ entirely.
  if (name) return humanizeIdentifier(name);
  return undefined;
}

export function humanizeIdentifier(identifier: string): string {
  return identifier
    .replace(/[_-]+/g, ' ')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/\b\w/g, (c) => c.toUpperCase());
}
