import * as t from '@babel/types';
import type { ValidationKind } from '../../core/types';

/**
 * Field constraints declared through a validation library rather than in
 * markup.
 *
 * Extraction assumed a required field looks like a `required` attribute. Real
 * single-page applications almost never do that: they declare the rules in a
 * schema and render the error from it. Measured on a real Vue application —
 * 62 files declare rules through Vuelidate, 96 input fields were found, and
 * ZERO were recorded as required, so not one "submit the form with an empty
 * field" test could be generated. That shape of test is the single most
 * common one in the QA suite this platform is being compared against.
 *
 * This module only understands the declaration. It is deliberately separate
 * from the JavaScript extractor so the shape can be unit-tested directly,
 * and so a second library (yup, vee-validate, zod) becomes another reader
 * rather than another branch inside one large visitor.
 */

export interface DeclaredFieldRule {
  /** Field the rule constrains, e.g. `username`. */
  field: string;
  /** Validator name as written, e.g. `required`, `minLength`, `noEmoji`. */
  rule: string;
  kind: ValidationKind;
  /** Literal argument where the validator takes one, e.g. 2 for `minLength(2)`. */
  param?: string | number;
  /** Dotted path to the field within the schema, e.g. `form.username`. */
  path: string;
  line: number;
}

/**
 * Validator name -> the platform's validation kind.
 *
 * Covers Vuelidate's built-in set. A name that is not listed is still
 * recorded, as `custom`: an application's own validator (`noEmoji` in the
 * measured app) constrains the field just as really as a built-in one, and
 * dropping it would silently lose a rule a tester needs.
 */
const VALIDATOR_KINDS: Record<string, ValidationKind> = {
  required: 'required',
  requiredif: 'required',
  requiredunless: 'required',
  minlength: 'length',
  maxlength: 'length',
  minvalue: 'range',
  maxvalue: 'range',
  between: 'range',
  email: 'format',
  url: 'format',
  alpha: 'format',
  alphanum: 'format',
  numeric: 'format',
  integer: 'format',
  decimal: 'format',
  ipaddress: 'format',
  macaddress: 'format',
  sameas: 'comparison',
};

/** Keys that structure a schema rather than name a field. */
const STRUCTURAL_KEYS = new Set(['$each', '$autoDirty', '$lazy', '$rewardEarly', '$validationGroups']);

export function validatorKind(name: string): ValidationKind {
  return VALIDATOR_KINDS[name.toLowerCase()] ?? 'custom';
}

/**
 * Read a Vuelidate schema object into per-field rules.
 *
 * Shape handled (both the Options API `validations: {...}` and a Composition
 * API `const rules = {...}` look identical at this point):
 *
 *     { form: { username: { required, minLength: minLength(2), noEmoji } } }
 *
 * The recursion stops at the first object whose properties are validators
 * rather than further nesting, which is what distinguishes a field from a
 * group without needing to know the application's own field names.
 */
export function readVuelidateSchema(node: t.Node): DeclaredFieldRule[] {
  if (!t.isObjectExpression(node)) return [];

  const rules: DeclaredFieldRule[] = [];
  walk(node, [], rules);
  return rules;
}

function walk(object: t.ObjectExpression, trail: string[], out: DeclaredFieldRule[]): void {
  for (const property of object.properties) {
    if (!t.isObjectProperty(property)) continue;

    const key = propertyName(property);
    if (!key || STRUCTURAL_KEYS.has(key)) continue;

    const value = property.value;
    if (!t.isObjectExpression(value)) continue;

    const path = [...trail, key];

    if (describesField(value)) {
      for (const rule of value.properties) {
        if (!t.isObjectProperty(rule) && !t.isObjectMethod(rule)) continue;

        const ruleName = propertyName(rule as t.ObjectProperty | t.ObjectMethod);
        if (!ruleName) continue;

        out.push({
          field: key,
          rule: ruleName,
          kind: validatorKind(ruleName),
          param: t.isObjectProperty(rule) ? literalArgument(rule.value) : undefined,
          path: path.join('.'),
          line: rule.loc?.start.line ?? object.loc?.start.line ?? 0,
        });
      }
      continue;
    }

    walk(value, path, out);
  }
}

/**
 * Whether an object names validators (a field) or further groups (a section).
 *
 * A field's values are validator references (`required`), validator calls
 * (`minLength(2)`) or inline functions — never further object literals. A
 * group's values are objects. Deciding structurally means an app can name its
 * sections anything at all and still be read correctly.
 */
function describesField(object: t.ObjectExpression): boolean {
  const properties = object.properties.filter(
    (p): p is t.ObjectProperty | t.ObjectMethod => t.isObjectProperty(p) || t.isObjectMethod(p),
  );
  if (!properties.length) return false;

  return properties.every((p) => t.isObjectMethod(p) || !t.isObjectExpression((p as t.ObjectProperty).value));
}

/** The literal a validator was configured with, e.g. 2 from `minLength(2)`. */
function literalArgument(value: t.Node): string | number | undefined {
  if (!t.isCallExpression(value)) return undefined;

  const [first] = value.arguments;
  if (t.isNumericLiteral(first)) return first.value;
  if (t.isStringLiteral(first)) return first.value;
  return undefined;
}

function propertyName(property: t.ObjectProperty | t.ObjectMethod): string | undefined {
  if (t.isIdentifier(property.key)) return property.key.name;
  if (t.isStringLiteral(property.key)) return property.key.value;
  return undefined;
}

/**
 * A human-readable statement of the rule, used as the validation's
 * description and as the basis of a generated scenario's title.
 */
export function describeRule(rule: DeclaredFieldRule): string {
  const field = rule.field;
  switch (rule.kind) {
    case 'required':
      return `${field} is required`;
    case 'length':
      return rule.param !== undefined
        ? `${field} must be ${/^min/i.test(rule.rule) ? 'at least' : 'at most'} ${rule.param} characters`
        : `${field} has a length constraint (${rule.rule})`;
    case 'range':
      return rule.param !== undefined
        ? `${field} must be ${/^min/i.test(rule.rule) ? 'at least' : 'at most'} ${rule.param}`
        : `${field} has a value range constraint (${rule.rule})`;
    case 'format':
      return `${field} must be a valid ${rule.rule.toLowerCase()}`;
    case 'comparison':
      return `${field} must match the value it is compared against (${rule.rule})`;
    default:
      // An application's own validator: name it rather than guess its meaning.
      return `${field} must satisfy "${rule.rule}"`;
  }
}
