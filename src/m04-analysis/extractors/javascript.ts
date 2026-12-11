import { parse, type ParserOptions } from '@babel/parser';
import _traverse, { type NodePath } from '@babel/traverse';
import * as t from '@babel/types';
import { makeEvidence } from '../../core/evidence';
import { stableId } from '../../core/ids';
import { resolveRelativeImport } from '../../core/paths';
import type {
  ApiCall,
  AuthCheck,
  ClassSymbol,
  DbOperation,
  EventHandlerBinding,
  FileAnalysis,
  FileRecord,
  FunctionSymbol,
  HttpMethod,
  ImportRecord,
  NavigationTarget,
  OutboundCall,
  RouteDefinition,
  UIElement,
  UIElementKind,
  ValidationRule,
  ValidationKind,
} from '../../core/types';
import {
  emptyAnalysis,
  isDynamicUrl,
  normalizeHttpMethod,
  sliceLines,
  type Extractor,
  type ExtractorContext,
} from '../extractor';
import { buildLocatorHints, deriveLabel, TEST_ID_ATTRIBUTES, type LocatorSourceAttributes } from '../locators';
import { describeRule, readVuelidateSchema, type DeclaredFieldRule } from './form-validation';

// @babel/traverse ships a CJS default export that interop sometimes wraps twice.
const traverse = ((_traverse as unknown as { default?: typeof _traverse }).default ??
  _traverse) as typeof _traverse;

/**
 * JavaScript / TypeScript / JSX / TSX extractor.
 *
 * Uses a real AST rather than regex because the information that matters most -
 * which element a handler is bound to, what URL a fetch actually targets, which
 * field a validation guards - is structural. Regex would produce plausible
 * answers, and plausible-but-wrong is precisely the failure mode this platform
 * exists to prevent.
 */

const JSX_TAG_KINDS: Record<string, UIElementKind> = {
  form: 'form',
  input: 'input',
  textarea: 'textarea',
  select: 'select',
  option: 'option',
  button: 'button',
  a: 'link',
  table: 'table',
  img: 'image',
  nav: 'nav',
  ul: 'list',
  ol: 'list',
  label: 'label',
  dialog: 'dialog',
  h1: 'heading',
  h2: 'heading',
  h3: 'heading',
  h4: 'heading',
  h5: 'heading',
  h6: 'heading',
};

/** Component libraries whose capitalised components map to known element kinds. */
const COMPONENT_TAG_KINDS: Record<string, UIElementKind> = {
  Button: 'button',
  IconButton: 'button',
  SubmitButton: 'button',
  Input: 'input',
  TextField: 'input',
  TextInput: 'input',
  Field: 'input',
  Select: 'select',
  Dropdown: 'select',
  Checkbox: 'checkbox',
  Radio: 'radio',
  Switch: 'checkbox',
  TextArea: 'textarea',
  Textarea: 'textarea',
  Form: 'form',
  Link: 'link',
  NavLink: 'link',
  Table: 'table',
  DataGrid: 'table',
  Modal: 'dialog',
  Dialog: 'dialog',
};

export class JavaScriptExtractor implements Extractor {
  readonly name = 'babel-javascript';
  readonly languages = ['JavaScript', 'TypeScript'];
  readonly priority = 100;

  supports(file: FileRecord): boolean {
    return this.languages.includes(file.language ?? '');
  }

  extract(context: ExtractorContext): FileAnalysis {
    const { file, content, knownFiles } = context;
    const analysis = emptyAnalysis(file.path, file.language ?? 'JavaScript', this.name);

    let ast: t.File;
    try {
      ast = parse(content, buildParserOptions(file.path, context.syntax));
    } catch (error) {
      analysis.status = 'failed';
      analysis.diagnostics.push(`Parse error: ${(error as Error).message}`);
      return analysis;
    }

    const state = new ExtractionState(file.path, content, knownFiles, analysis, context.configValues);

    try {
      traverse(ast, {
        ImportDeclaration: (path) => state.visitImport(path),
        CallExpression: (path) => state.visitCall(path),
        FunctionDeclaration: (path) => state.visitFunctionDeclaration(path),
        FunctionExpression: (path) => state.visitFunctionExpression(path),
        ArrowFunctionExpression: (path) => state.visitArrowFunction(path),
        ClassDeclaration: (path) => state.visitClass(path),
        ClassMethod: (path) => state.visitClassMethod(path),
        JSXElement: (path) => state.visitJsxElement(path),
        IfStatement: (path) => state.visitIfStatement(path),
        ThrowStatement: (path) => state.visitThrow(path),
        ObjectProperty: (path) => state.visitObjectProperty(path),
        VariableDeclarator: (path) => state.visitVariableDeclarator(path),
        ObjectMethod: (path) => state.visitObjectMethod(path),
      });
    } catch (error) {
      analysis.status = 'partial';
      analysis.diagnostics.push(`Traversal aborted: ${(error as Error).message}`);
    }

    state.finalize();
    return analysis;
  }
}

function buildParserOptions(filePath: string, syntax?: ExtractorContext['syntax']): ParserOptions {
  // An explicit hint wins: embedded `<script lang="ts">` lives in a file whose
  // extension describes the host document, not the script.
  const isTypeScript = syntax ? syntax === 'ts' || syntax === 'tsx' : /\.(ts|tsx|mts|cts)$/i.test(filePath);
  const isJsx = syntax ? syntax === 'jsx' || syntax === 'tsx' : /\.(jsx|tsx)$/i.test(filePath);

  const plugins: ParserOptions['plugins'] = [
    'classProperties',
    'classPrivateProperties',
    'classPrivateMethods',
    'decorators-legacy',
    'dynamicImport',
    'exportDefaultFrom',
    'exportNamespaceFrom',
    'objectRestSpread',
    'optionalChaining',
    'nullishCoalescingOperator',
    'topLevelAwait',
  ];

  // JSX is enabled for plain .js too: a great many React codebases put JSX in
  // .js files, and failing to parse them would silently lose the entire UI.
  if (isTypeScript) plugins.push('typescript');
  if (isJsx || !isTypeScript) plugins.push('jsx');

  return {
    sourceType: 'unambiguous',
    allowReturnOutsideFunction: true,
    allowAwaitOutsideFunction: true,
    allowSuperOutsideMethod: true,
    allowUndeclaredExports: true,
    errorRecovery: true,
    plugins,
  };
}

class ExtractionState {
  private readonly uiElements: UIElement[] = [];
  private readonly functions: FunctionSymbol[] = [];
  private readonly classes: ClassSymbol[] = [];
  private readonly routes: RouteDefinition[] = [];
  private readonly apiCalls: ApiCall[] = [];
  private readonly eventHandlers: EventHandlerBinding[] = [];
  private readonly validations: ValidationRule[] = [];
  private readonly dbOperations: DbOperation[] = [];
  private readonly authChecks: AuthCheck[] = [];
  private readonly imports: ImportRecord[] = [];
  private readonly navigation: NavigationTarget[] = [];
  private readonly outboundCalls: OutboundCall[] = [];

  /** Names imported from each module, used to recognise router/http libraries. */
  private readonly importedFrom = new Map<string, string>();
  private readonly seen = new Set<string>();

  /** Variable names that hold a configured base URL, and the value they hold. */
  private readonly envAliases = new Map<string, string>();

  constructor(
    private readonly filePath: string,
    private readonly content: string,
    private readonly knownFiles: Set<string>,
    private readonly analysis: FileAnalysis,
    private readonly configValues?: Record<string, string>,
  ) {}

  /**
   * Record `const BASE_URL = import.meta.env.VITE_APP_API_URL` so a URL
   * composed from `BASE_URL` can later be resolved to a real endpoint.
   *
   * Without this the endpoint stays `${BASE_URL}/api/sections`, matches no
   * backend route, and the whole UI -> API -> handler -> data chain goes
   * untraced - measured as 0 flows on a real application.
   */
  /**
   * Options API written as a method: `validations() { return {...} }`.
   * Same schema, different syntax - both forms appear across one codebase.
   */
  visitObjectMethod(path: NodePath<t.ObjectMethod>): void {
    if (!t.isIdentifier(path.node.key, { name: 'validations' })) return;

    for (const statement of path.node.body.body) {
      if (t.isReturnStatement(statement) && statement.argument) {
        this.recordDeclaredRules(readVuelidateSchema(statement.argument), statement.argument);
      }
    }
  }

  /**
   * Turn schema-declared constraints into validation rules.
   *
   * Recorded as `frontend` layer and tied to the field name, which is what
   * lets Module 05 attach them to the feature whose form contains that field
   * and Module 06 generate the empty/too-short/invalid-format cases.
   */
  private recordDeclaredRules(rules: DeclaredFieldRule[], node: t.Node): void {
    for (const rule of rules) {
      this.validations.push({
        rule_id: stableId('VAL', this.filePath, rule.path, rule.rule),
        kind: rule.kind,
        description: describeRule(rule),
        field: rule.field,
        params: rule.param !== undefined ? { [rule.rule]: rule.param } : undefined,
        layer: 'frontend',
        evidence: this.evidence(
          node,
          `"${rule.field}" declares ${rule.rule}${rule.param !== undefined ? `(${rule.param})` : ''} in the validation schema`,
          undefined,
          0.9,
        ),
      });
    }
  }

  visitVariableDeclarator(path: NodePath<t.VariableDeclarator>): void {
    if (!this.configValues) return;
    const { id, init } = path.node;
    if (!t.isIdentifier(id) || !init) return;

    const key = environmentKey(init);
    if (!key) return;

    const value = this.configValues[key];
    if (value) this.envAliases.set(id.name, value);
  }

  /**
   * Substitute configured values into an endpoint built at runtime.
   *
   * Both spellings collapse to the same `${NAME}` marker upstream: a direct
   * `import.meta.env.VITE_APP_API_URL` renders as the env key, and an alias
   * renders as the variable name. So one lookup table covers both.
   */
  private resolveConfiguredUrl(url: string): string {
    if (!url.includes('${')) return url;

    return url.replace(/\$\{([^}]+)\}/g, (whole, name: string) => {
      const resolved = this.envAliases.get(name) ?? this.configValues?.[name];
      if (!resolved) return whole;

      // Substitute the base's PATH, not its origin. The host is a deployment
      // detail that changes per environment, and keeping it would make the
      // call look like a third-party URL: the binder classifies anything
      // absolute as external by definition, so resolving to
      // `http://127.0.0.1:43756/ilsWebApi/api/x` would move the call further
      // from its handler rather than closer. `/ilsWebApi/api/x` is what the
      // backend route actually has to match.
      const mounted = resolved.match(/^https?:\/\/[^/]+(\/.*)?$/i);
      const base = mounted ? (mounted[1] ?? '') : resolved;

      // A base conventionally ends with `/` while the composed suffix starts
      // with one; collapsing avoids `//api/x`.
      return base.replace(/\/+$/, '');
    });
  }

  finalize(): void {
    // Endpoints are resolved before publication so every downstream consumer -
    // binding, flows, evidence - sees the real path rather than a template.
    for (const call of this.apiCalls) {
      const resolved = this.resolveConfiguredUrl(call.url);
      if (resolved === call.url) continue;
      call.url = resolved;
      // Resolution can make a formerly runtime-only URL fully static.
      call.dynamic = isDynamicUrl(resolved);
    }

    this.analysis.ui_elements = this.uiElements;
    this.analysis.functions = this.functions;
    this.analysis.classes = this.classes;
    this.analysis.routes = this.routes;
    this.analysis.api_calls = this.apiCalls;
    this.analysis.event_handlers = this.eventHandlers;
    this.analysis.validations = this.validations;
    this.analysis.db_operations = this.dbOperations;
    this.analysis.auth_checks = this.authChecks;
    this.analysis.imports = this.imports;
    this.analysis.navigation = this.navigation;
    this.analysis.outbound_calls = this.outboundCalls;
  }

  private line(node: t.Node): number {
    return node.loc?.start.line ?? 0;
  }

  private endLine(node: t.Node): number {
    return node.loc?.end.line ?? this.line(node);
  }

  private snippet(node: t.Node, maxLines = 6): string {
    const start = this.line(node);
    const end = Math.min(this.endLine(node), start + maxLines - 1);
    return sliceLines(this.content, start, end);
  }

  private evidence(node: t.Node, note: string, symbol?: string, confidence = 0.95) {
    return makeEvidence({
      file: this.filePath,
      symbol,
      line_start: this.line(node),
      line_end: this.endLine(node),
      snippet: this.snippet(node),
      type: 'ast-node',
      confidence,
      note,
    });
  }

  /** Guards against recording the same finding twice from nested visitors. */
  private once(key: string): boolean {
    if (this.seen.has(key)) return false;
    this.seen.add(key);
    return true;
  }

  // -- Imports ------------------------------------------------------------

  visitImport(path: NodePath<t.ImportDeclaration>): void {
    const specifier = path.node.source.value;
    const symbols: string[] = [];

    for (const spec of path.node.specifiers) {
      if (t.isImportDefaultSpecifier(spec) || t.isImportNamespaceSpecifier(spec)) {
        symbols.push(spec.local.name);
        this.importedFrom.set(spec.local.name, specifier);
      } else if (t.isImportSpecifier(spec)) {
        const imported = t.isIdentifier(spec.imported) ? spec.imported.name : spec.imported.value;
        symbols.push(imported);
        this.importedFrom.set(spec.local.name, specifier);
      }
    }

    const resolved = resolveRelativeImport(this.filePath, specifier, this.knownFiles);

    this.imports.push({
      specifier,
      resolved_path: resolved,
      external: !specifier.startsWith('.'),
      symbols,
      line: this.line(path.node),
    });
  }

  // -- Functions & classes ------------------------------------------------

  visitFunctionDeclaration(path: NodePath<t.FunctionDeclaration>): void {
    const name = path.node.id?.name;
    if (!name) return;
    this.recordFunction(name, path.node, path, inferFunctionKind(name, path));
  }

  visitFunctionExpression(path: NodePath<t.FunctionExpression>): void {
    const name = path.node.id?.name ?? inferAssignedName(path);
    if (!name) return;
    this.recordFunction(name, path.node, path, inferFunctionKind(name, path));
  }

  visitArrowFunction(path: NodePath<t.ArrowFunctionExpression>): void {
    const name = inferAssignedName(path);
    if (!name) return;
    this.recordFunction(name, path.node, path, inferFunctionKind(name, path));
  }

  visitClassMethod(path: NodePath<t.ClassMethod>): void {
    if (!t.isIdentifier(path.node.key)) return;
    const owner = findEnclosingClassName(path);
    this.recordFunction(path.node.key.name, path.node, path, 'method', owner);
  }

  private recordFunction(
    name: string,
    node: t.Function,
    path: NodePath,
    kind: FunctionSymbol['kind'],
    owner?: string,
  ): void {
    if (!this.once(`fn:${name}:${this.line(node)}`)) return;

    const params = node.params.map((param, index) => ({
      name: parameterName(param, index),
      optional: t.isAssignmentPattern(param) || (t.isIdentifier(param) && param.optional === true),
    }));

    const calls = collectCallNames(path);

    this.functions.push({
      symbol_id: stableId('FN', this.filePath, name, String(this.line(node))),
      name,
      kind,
      owner,
      params,
      is_async: Boolean((node as t.FunctionDeclaration).async),
      is_exported: isExported(path),
      line_start: this.line(node),
      line_end: this.endLine(node),
      calls,
      evidence: this.evidence(node, `function "${name}" declared`, name, 0.97),
    });
  }

  visitClass(path: NodePath<t.ClassDeclaration>): void {
    const name = path.node.id?.name;
    if (!name) return;

    const methods = path.node.body.body
      .filter((member): member is t.ClassMethod => t.isClassMethod(member) && t.isIdentifier(member.key))
      .map((member) => (member.key as t.Identifier).name);

    const superClass = t.isIdentifier(path.node.superClass) ? path.node.superClass.name : undefined;

    this.classes.push({
      symbol_id: stableId('CLS', this.filePath, name),
      name,
      kind: inferClassKind(name, superClass),
      extends: superClass,
      methods,
      line_start: this.line(path.node),
      line_end: this.endLine(path.node),
      evidence: this.evidence(path.node, `class "${name}" declared`, name, 0.97),
    });
  }

  // -- JSX / UI -----------------------------------------------------------

  visitJsxElement(path: NodePath<t.JSXElement>): void {
    const opening = path.node.openingElement;
    if (!t.isJSXIdentifier(opening.name)) return;

    const tag = opening.name.name;
    const kind = resolveElementKind(tag, opening);
    if (!kind) return;

    const attributes = readJsxAttributes(opening);
    const enclosingComponent = findEnclosingComponentName(path);

    // `<input type="hidden">` cannot be interacted with; recording it would
    // invite tests that can never pass.
    if (kind === 'input' && attributes.type?.toLowerCase() === 'hidden') return;

    const inputType = attributes.type;
    const effectiveKind: UIElementKind =
      kind === 'input' && inputType === 'checkbox'
        ? 'checkbox'
        : kind === 'input' && inputType === 'radio'
          ? 'radio'
          : kind === 'input' && (inputType === 'submit' || inputType === 'button')
            ? 'button'
            : kind;

    const text = extractJsxText(path.node);
    const testId = TEST_ID_ATTRIBUTES.map((attr) => attributes[attr]).find(Boolean);

    const label = deriveLabel(
      attributes['aria-label'],
      attributes['aria-label'],
      attributes.name,
      attributes.placeholder,
    );

    const locatorSource: LocatorSourceAttributes = {
      testId,
      domId: attributes.id,
      name: attributes.name,
      label: attributes['aria-label'] ?? (effectiveKind === 'button' || effectiveKind === 'link' ? undefined : label),
      placeholder: attributes.placeholder,
      text: text ?? attributes.value,
      altText: attributes.alt,
      title: attributes.title,
      role: attributes.role,
      className: attributes.className,
      tag: tag.toLowerCase(),
    };

    const evidenceBase = {
      file: this.filePath,
      symbol: enclosingComponent,
      line_start: this.line(opening),
      line_end: this.endLine(opening),
      snippet: this.snippet(opening, 4),
    };

    const handlers = Object.entries(attributes)
      .filter(([key]) => /^on[A-Z]/.test(key))
      .map(([event, symbol]) => ({ event: event.replace(/^on/, '').toLowerCase(), symbol }))
      .filter((h): h is { event: string; symbol: string } => Boolean(h.symbol));

    const element: UIElement = {
      element_id: stableId('UI', this.filePath, tag, attributes.name ?? attributes.id ?? text ?? String(this.line(opening))),
      kind: effectiveKind,
      name: attributes.name,
      dom_id: attributes.id,
      test_id: testId,
      label: locatorSource.label,
      input_type: inputType,
      placeholder: attributes.placeholder,
      role: attributes.role,
      href: attributes.href,
      text: text ?? undefined,
      required: attributes.required !== undefined ? attributes.required !== 'false' : undefined,
      max_length: numeric(attributes.maxLength ?? attributes.maxlength),
      min_length: numeric(attributes.minLength ?? attributes.minlength),
      min: attributes.min,
      max: attributes.max,
      pattern: attributes.pattern,
      disabled: attributes.disabled !== undefined ? attributes.disabled !== 'false' : undefined,
      handlers,
      parent_form: findEnclosingFormName(path),
      locator_hints: buildLocatorHints(locatorSource, effectiveKind, inputType, evidenceBase),
      evidence: makeEvidence({
        ...evidenceBase,
        type: 'ast-node',
        confidence: 0.96,
        note: `<${tag}> rendered in ${enclosingComponent ?? 'module scope'}`,
      }),
    };

    this.uiElements.push(element);

    for (const handler of handlers) {
      this.eventHandlers.push({
        binding_id: stableId('EVT', this.filePath, element.element_id, handler.event),
        element_ref: element.element_id,
        event: handler.event,
        handler_symbol: handler.symbol,
        evidence: makeEvidence({
          ...evidenceBase,
          type: 'ast-node',
          confidence: 0.96,
          note: `on${capitalize(handler.event)} bound to ${handler.symbol}`,
        }),
      });
    }

    // HTML form actions are themselves an API surface.
    if (effectiveKind === 'form' && attributes.action) {
      this.apiCalls.push({
        call_id: stableId('API', this.filePath, attributes.action, attributes.method ?? 'GET'),
        url: attributes.action,
        method: normalizeHttpMethod(attributes.method ?? 'GET'),
        mechanism: 'form-action',
        dynamic: isDynamicUrl(attributes.action),
        enclosing_symbol: enclosingComponent,
        evidence: makeEvidence({
          ...evidenceBase,
          type: 'ast-node',
          confidence: 0.93,
          note: `form posts to ${attributes.action}`,
        }),
      });
    }
  }

  // -- Calls: API, routes, db, navigation, validation ---------------------

  visitCall(path: NodePath<t.CallExpression>): void {
    const callee = path.node.callee;
    const enclosing = findEnclosingFunctionName(path);

    // A call into an imported symbol is the edge a flow needs to cross into
    // a service module, where the request actually lives.
    if (t.isIdentifier(callee)) {
      const module = this.importedFrom.get(callee.name);
      if (module) {
        this.outboundCalls.push({
          symbol: callee.name,
          module,
          enclosing_symbol: enclosing,
          line: this.line(path.node),
        });
      }
    }

    // fetch('/api/employees', { method: 'POST' })
    if (t.isIdentifier(callee, { name: 'fetch' })) {
      this.recordApiCall(path, 'fetch', enclosing);
      return;
    }

    if (!t.isMemberExpression(callee)) return;

    const objectName = t.isIdentifier(callee.object) ? callee.object.name : undefined;
    const propertyName = t.isIdentifier(callee.property) ? callee.property.name : undefined;
    if (!propertyName) return;

    // axios.post(...) / api.get(...) / http.put(...)
    if (objectName && isHttpClientName(objectName, this.importedFrom)) {
      if (['get', 'post', 'put', 'patch', 'delete', 'head', 'options', 'request'].includes(propertyName)) {
        this.recordApiCall(path, 'axios', enclosing, propertyName.toUpperCase());
        return;
      }
    }

    // Express/Nest/Koa route registration: app.get('/employees', handler)
    if (
      objectName &&
      isRouterName(objectName, this.importedFrom) &&
      ['get', 'post', 'put', 'patch', 'delete', 'all', 'use'].includes(propertyName)
    ) {
      this.recordRoute(path, propertyName);
      return;
    }

    // react-router: navigate('/employees'), history.push('/employees')
    if (
      ['push', 'replace', 'navigate'].includes(propertyName) ||
      (objectName === 'router' && propertyName === 'push')
    ) {
      this.recordNavigation(path, enclosing);
      return;
    }

    // ORM / query-builder operations.
    this.recordDbOperation(path, propertyName, objectName, enclosing);

    // Schema-based validation: yup.string().required().max(100)
    this.recordSchemaValidation(path, propertyName, enclosing);
  }

  private recordApiCall(
    path: NodePath<t.CallExpression>,
    mechanism: ApiCall['mechanism'],
    enclosing: string | undefined,
    methodFromCallee?: string,
  ): void {
    const [urlArg, optionsArg] = path.node.arguments;
    const url = readStringish(urlArg);
    if (!url) {
      this.analysis.diagnostics.push(
        `Line ${this.line(path.node)}: HTTP call with a non-literal URL could not be resolved statically.`,
      );
      return;
    }

    let method: HttpMethod = methodFromCallee ? normalizeHttpMethod(methodFromCallee) : 'GET';
    let bodyFields: string[] | undefined;

    if (t.isObjectExpression(optionsArg)) {
      const methodProperty = findObjectProperty(optionsArg, 'method');
      if (methodProperty) method = normalizeHttpMethod(readStringish(methodProperty));

      const bodyProperty = findObjectProperty(optionsArg, 'body') ?? findObjectProperty(optionsArg, 'data');
      if (bodyProperty) bodyFields = readBodyFields(bodyProperty);
    } else if (mechanism === 'axios' && optionsArg) {
      bodyFields = readBodyFields(optionsArg);
    }

    const call: ApiCall = {
      call_id: stableId('API', this.filePath, url, method, String(this.line(path.node))),
      url,
      method,
      mechanism,
      dynamic: isDynamicUrl(url),
      enclosing_symbol: enclosing,
      body_fields: bodyFields,
      evidence: this.evidence(path.node, `${method} ${url} via ${mechanism}`, enclosing, 0.96),
    };

    this.apiCalls.push(call);
  }

  private recordRoute(path: NodePath<t.CallExpression>, verb: string): void {
    const [pathArg, ...rest] = path.node.arguments;
    const routePath = readStringish(pathArg);
    if (!routePath) return;

    // `app.use('/api', router)` mounts a sub-router rather than defining a leaf
    // route; record it as UNKNOWN method so nothing asserts against it.
    const method: HttpMethod = verb === 'use' || verb === 'all' ? 'UNKNOWN' : normalizeHttpMethod(verb);

    const handlerArg = rest[rest.length - 1];
    const handlerSymbol = t.isIdentifier(handlerArg)
      ? handlerArg.name
      : t.isMemberExpression(handlerArg) && t.isIdentifier(handlerArg.property)
        ? handlerArg.property.name
        : undefined;

    // Any middleware before the handler that looks like auth is evidence of a
    // protected route.
    const requiresAuth = rest
      .slice(0, -1)
      .some((arg) => t.isIdentifier(arg) && /auth|protect|requireLogin|ensureLogged|jwt|passport/i.test(arg.name));

    this.routes.push({
      route_id: stableId('RT', this.filePath, routePath, method),
      path: routePath,
      method,
      handler_symbol: handlerSymbol,
      framework: 'express-like',
      dynamic: isDynamicUrl(routePath),
      requires_auth: requiresAuth ? true : 'unknown',
      evidence: this.evidence(path.node, `route ${method} ${routePath} registered`, handlerSymbol, 0.95),
    });

    if (requiresAuth) {
      this.authChecks.push({
        check_id: stableId('AUTH', this.filePath, routePath),
        kind: 'authentication',
        enclosing_symbol: handlerSymbol,
        evidence: this.evidence(path.node, `route ${routePath} is wrapped in auth middleware`, handlerSymbol, 0.88),
      });
    }
  }

  private recordNavigation(path: NodePath<t.CallExpression>, enclosing: string | undefined): void {
    const target = readStringish(path.node.arguments[0]);
    if (!target || !target.startsWith('/')) return;

    this.navigation.push({
      nav_id: stableId('NAV', this.filePath, target),
      path: target,
      kind: 'redirect',
      component: enclosing,
      dynamic: isDynamicUrl(target),
      evidence: this.evidence(path.node, `navigates to ${target}`, enclosing, 0.9),
    });
  }

  private recordDbOperation(
    path: NodePath<t.CallExpression>,
    propertyName: string,
    objectName: string | undefined,
    enclosing: string | undefined,
  ): void {
    const VERB_MAP: Record<string, DbOperation['verb']> = {
      find: 'select',
      findOne: 'select',
      findAll: 'select',
      findMany: 'select',
      findById: 'select',
      findUnique: 'select',
      findFirst: 'select',
      select: 'select',
      get: 'select',
      query: 'unknown',
      create: 'insert',
      createMany: 'insert',
      insert: 'insert',
      save: 'upsert',
      add: 'insert',
      update: 'update',
      updateOne: 'update',
      updateMany: 'update',
      upsert: 'upsert',
      destroy: 'delete',
      delete: 'delete',
      deleteOne: 'delete',
      deleteMany: 'delete',
      remove: 'delete',
    };

    const verb = VERB_MAP[propertyName];
    if (!verb) return;

    // `array.find(...)`, `map.get(...)` and `formData.get(...)` are not database
    // operations. Require the receiver to look like a model, repository or table.
    //
    // The capitalisation test is deliberately case-SENSITIVE: a leading capital
    // is the convention for an ORM model (`Employee.findAll`). Making it
    // case-insensitive would match every lowercase identifier and classify
    // `form.get('name')` as a SELECT, which then propagates a bogus entity
    // through the registry and into feature names.
    const looksLikeModel = /^[A-Z]/.test(objectName ?? '');
    const looksLikeDataAccess = /model|repo|repository|table|db|prisma|knex|collection|dao|query/i.test(
      objectName ?? '',
    );

    if (!objectName || (!looksLikeModel && !looksLikeDataAccess)) return;

    if (!this.once(`db:${objectName}:${propertyName}:${this.line(path.node)}`)) return;

    this.dbOperations.push({
      operation_id: stableId('DB', this.filePath, objectName, propertyName, String(this.line(path.node))),
      verb,
      entities: [objectName],
      enclosing_symbol: enclosing,
      evidence: this.evidence(path.node, `${verb} on "${objectName}" via .${propertyName}()`, enclosing, 0.8),
    });
  }

  private recordSchemaValidation(
    path: NodePath<t.CallExpression>,
    propertyName: string,
    enclosing: string | undefined,
  ): void {
    const SCHEMA_RULES: Record<string, ValidationKind> = {
      required: 'required',
      notRequired: 'custom',
      email: 'format',
      url: 'format',
      uuid: 'format',
      matches: 'format',
      regex: 'format',
      min: 'range',
      max: 'range',
      length: 'length',
      minLength: 'length',
      maxLength: 'length',
      positive: 'range',
      integer: 'type',
      oneOf: 'enum',
    };

    const kind = SCHEMA_RULES[propertyName];
    if (!kind) return;

    // Only treat it as a validation when the chain root looks like a schema.
    const root = memberChainRoot(path.node.callee);
    if (!root || !/^(?:yup|z|Joi|joi|schema|validator)$/i.test(root)) return;

    const field = inferSchemaFieldName(path);
    const argument = path.node.arguments[0];
    const paramValue = t.isNumericLiteral(argument)
      ? argument.value
      : t.isStringLiteral(argument)
        ? argument.value
        : undefined;

    const description =
      kind === 'required'
        ? `${field ?? 'Field'} is required`
        : kind === 'format' && propertyName === 'email'
          ? `${field ?? 'Field'} must be a valid email address`
          : paramValue !== undefined
            ? `${field ?? 'Field'} ${propertyName} is ${paramValue}`
            : `${field ?? 'Field'} must satisfy ${propertyName}`;

    this.validations.push({
      rule_id: stableId('VAL', this.filePath, field ?? '', propertyName, String(this.line(path.node))),
      kind,
      description,
      field,
      params: paramValue !== undefined ? { [propertyName]: paramValue } : undefined,
      enclosing_symbol: enclosing,
      layer: 'frontend',
      evidence: this.evidence(path.node, `schema validation .${propertyName}()`, enclosing, 0.9),
    });
  }

  // -- Imperative validation: if (!x) throw / setError -------------------

  visitIfStatement(path: NodePath<t.IfStatement>): void {
    const test = path.node.test;
    const consequent = path.node.consequent;

    const thrown = findThrownMessage(consequent);
    const errorMessage = thrown ?? findErrorAssignmentMessage(consequent);
    if (!errorMessage) return;

    const field = inferGuardedField(test);
    const kind = inferValidationKind(test, errorMessage);
    const enclosing = findEnclosingFunctionName(path);

    if (!this.once(`val:${this.line(path.node)}`)) return;

    this.validations.push({
      rule_id: stableId('VAL', this.filePath, errorMessage, String(this.line(path.node))),
      kind,
      // The message found in source IS the rule. Nothing is added to it.
      description: errorMessage,
      field,
      message: errorMessage,
      params: extractComparisonParams(test),
      enclosing_symbol: enclosing,
      layer: 'backend',
      evidence: this.evidence(path.node, `guard rejects input with "${errorMessage}"`, enclosing, 0.93),
    });
  }

  visitThrow(path: NodePath<t.ThrowStatement>): void {
    // Throws inside an if-statement are already captured with their condition.
    if (path.findParent((p) => p.isIfStatement())) return;

    const message = readThrowMessage(path.node);
    if (!message) return;

    const enclosing = findEnclosingFunctionName(path);
    if (!this.once(`throw:${this.line(path.node)}`)) return;

    this.validations.push({
      rule_id: stableId('VAL', this.filePath, message, String(this.line(path.node))),
      kind: 'custom',
      description: message,
      message,
      enclosing_symbol: enclosing,
      layer: 'backend',
      evidence: this.evidence(path.node, `throws "${message}"`, enclosing, 0.85),
    });
  }

  /** React Router route objects: { path: '/employees', element: <List/> } */
  visitObjectProperty(path: NodePath<t.ObjectProperty>): void {
    // Options API: `validations: { form: { username: { required } } }`
    if (t.isIdentifier(path.node.key, { name: 'validations' })) {
      this.recordDeclaredRules(readVuelidateSchema(path.node.value), path.node);
      return;
    }

    if (!t.isIdentifier(path.node.key, { name: 'path' })) return;

    const value = readStringish(path.node.value);
    if (!value || !value.startsWith('/')) return;

    const parent = path.parentPath;
    if (!parent?.isObjectExpression()) return;

    const elementProperty =
      findObjectProperty(parent.node, 'element') ?? findObjectProperty(parent.node, 'component');
    if (!elementProperty) return;

    const component = t.isJSXElement(elementProperty)
      ? jsxTagName(elementProperty)
      : t.isIdentifier(elementProperty)
        ? elementProperty.name
        : undefined;

    this.navigation.push({
      nav_id: stableId('NAV', this.filePath, value),
      path: value,
      kind: 'client-route',
      component,
      dynamic: isDynamicUrl(value),
      evidence: this.evidence(path.node, `client route ${value} renders ${component ?? 'an element'}`, component, 0.93),
    });
  }
}

// ---------------------------------------------------------------------------
// AST helpers
// ---------------------------------------------------------------------------

function resolveElementKind(tag: string, opening: t.JSXOpeningElement): UIElementKind | undefined {
  const lower = tag.toLowerCase();
  if (JSX_TAG_KINDS[lower]) return JSX_TAG_KINDS[lower];
  if (COMPONENT_TAG_KINDS[tag]) return COMPONENT_TAG_KINDS[tag];

  // A custom component carrying form-control attributes behaves like one.
  const attributes = readJsxAttributes(opening);
  if (attributes.name && (attributes.value !== undefined || attributes.placeholder || attributes.onChange)) {
    return 'input';
  }
  if (attributes.onClick && /button|btn|submit|action/i.test(tag)) return 'button';

  return undefined;
}

function readJsxAttributes(opening: t.JSXOpeningElement): Record<string, string> {
  const result: Record<string, string> = {};

  for (const attribute of opening.attributes) {
    if (!t.isJSXAttribute(attribute) || !t.isJSXIdentifier(attribute.name)) continue;

    const key = attribute.name.name;
    const value = attribute.value;

    if (value === null) {
      // Boolean shorthand: `required` means required={true}.
      result[key] = 'true';
    } else if (t.isStringLiteral(value)) {
      result[key] = value.value;
    } else if (t.isJSXExpressionContainer(value)) {
      const expression = value.expression;
      if (t.isStringLiteral(expression)) result[key] = expression.value;
      else if (t.isNumericLiteral(expression)) result[key] = String(expression.value);
      else if (t.isBooleanLiteral(expression)) result[key] = String(expression.value);
      else if (t.isIdentifier(expression)) result[key] = expression.name;
      else if (t.isMemberExpression(expression) && t.isIdentifier(expression.property)) {
        result[key] = expression.property.name;
      } else if (t.isArrowFunctionExpression(expression) || t.isFunctionExpression(expression)) {
        // Inline handler: record the function it delegates to, when obvious.
        const inner = inlineHandlerTarget(expression);
        if (inner) result[key] = inner;
      } else if (t.isTemplateLiteral(expression)) {
        result[key] = templateLiteralToString(expression);
      }
    }
  }

  return result;
}

function inlineHandlerTarget(fn: t.ArrowFunctionExpression | t.FunctionExpression): string | undefined {
  const body = fn.body;

  // () => saveEmployee()
  if (t.isCallExpression(body) && t.isIdentifier(body.callee)) return body.callee.name;

  if (t.isBlockStatement(body)) {
    for (const statement of body.body) {
      const expression = t.isExpressionStatement(statement) ? statement.expression : undefined;
      if (t.isCallExpression(expression) && t.isIdentifier(expression.callee)) return expression.callee.name;
      if (
        t.isAwaitExpression(expression) &&
        t.isCallExpression(expression.argument) &&
        t.isIdentifier(expression.argument.callee)
      ) {
        return expression.argument.callee.name;
      }
    }
  }
  return undefined;
}

function extractJsxText(element: t.JSXElement): string | undefined {
  const parts: string[] = [];

  for (const child of element.children) {
    if (t.isJSXText(child)) {
      const text = child.value.trim();
      if (text) parts.push(text);
    } else if (t.isJSXExpressionContainer(child) && t.isStringLiteral(child.expression)) {
      parts.push(child.expression.value);
    } else if (t.isJSXElement(child)) {
      // One level of nesting covers <button><span>Save</span></button>.
      const nested = extractJsxText(child);
      if (nested) parts.push(nested);
    }
  }

  const text = parts.join(' ').replace(/\s+/g, ' ').trim();
  return text || undefined;
}

function jsxTagName(element: t.JSXElement): string | undefined {
  const name = element.openingElement.name;
  return t.isJSXIdentifier(name) ? name.name : undefined;
}

function readStringish(node: t.Node | null | undefined): string | undefined {
  if (!node) return undefined;
  if (t.isStringLiteral(node)) return node.value;
  if (t.isTemplateLiteral(node)) return templateLiteralToString(node);
  if (t.isObjectProperty(node)) return readStringish(node.value);
  if (t.isBinaryExpression(node) && node.operator === '+') {
    const left = readStringish(node.left as t.Node);
    const right = readStringish(node.right);
    if (left !== undefined || right !== undefined) return `${left ?? '${expr}'}${right ?? '${expr}'}`;
  }
  return undefined;
}

/**
 * The environment key an expression reads, for `import.meta.env.KEY` and
 * `process.env.KEY`. Generic across bundlers: Vite, CRA, Next and Angular all
 * surface configuration through one of these two shapes.
 */
function environmentKey(node: t.Node): string | undefined {
  if (!t.isMemberExpression(node)) return undefined;

  const key = t.isIdentifier(node.property)
    ? node.property.name
    : t.isStringLiteral(node.property)
      ? node.property.value
      : undefined;
  if (!key) return undefined;

  const object = node.object;
  if (!t.isMemberExpression(object)) return undefined;

  const objectProperty = t.isIdentifier(object.property) ? object.property.name : undefined;
  if (objectProperty !== 'env') return undefined;

  // `process.env.X` or `import.meta.env.X`
  if (t.isIdentifier(object.object, { name: 'process' })) return key;
  if (t.isMetaProperty(object.object)) return key;

  return undefined;
}

/** Preserves interpolation markers so `isDynamicUrl` can see them. */
function templateLiteralToString(node: t.TemplateLiteral): string {
  let result = '';
  for (let i = 0; i < node.quasis.length; i++) {
    result += node.quasis[i].value.cooked ?? node.quasis[i].value.raw;
    if (i < node.expressions.length) {
      const expression = node.expressions[i];
      const name = t.isIdentifier(expression)
        ? expression.name
        : t.isMemberExpression(expression) && t.isIdentifier(expression.property)
          ? expression.property.name
          : 'expr';
      result += `\${${name}}`;
    }
  }
  return result;
}

function findObjectProperty(object: t.Node, key: string): t.Node | undefined {
  if (!t.isObjectExpression(object)) return undefined;

  for (const property of object.properties) {
    if (!t.isObjectProperty(property)) continue;
    const propertyKey = t.isIdentifier(property.key)
      ? property.key.name
      : t.isStringLiteral(property.key)
        ? property.key.value
        : undefined;
    if (propertyKey === key) return property.value;
  }
  return undefined;
}

/** Field names in a request body, e.g. JSON.stringify({ name, email }). */
function readBodyFields(node: t.Node): string[] | undefined {
  let target = node;

  if (t.isCallExpression(node)) {
    const callee = node.callee;
    const isStringify =
      t.isMemberExpression(callee) &&
      t.isIdentifier(callee.object, { name: 'JSON' }) &&
      t.isIdentifier(callee.property, { name: 'stringify' });
    if (isStringify && node.arguments[0]) target = node.arguments[0];
  }

  if (!t.isObjectExpression(target)) return undefined;

  const fields: string[] = [];
  for (const property of target.properties) {
    if (t.isObjectProperty(property)) {
      if (t.isIdentifier(property.key)) fields.push(property.key.name);
      else if (t.isStringLiteral(property.key)) fields.push(property.key.value);
    } else if (t.isSpreadElement(property) && t.isIdentifier(property.argument)) {
      fields.push(`...${property.argument.name}`);
    }
  }
  return fields.length ? fields : undefined;
}

function findThrownMessage(node: t.Node): string | undefined {
  if (t.isThrowStatement(node)) return readThrowMessage(node);

  if (t.isBlockStatement(node)) {
    for (const statement of node.body) {
      if (t.isThrowStatement(statement)) return readThrowMessage(statement);
    }
  }
  return undefined;
}

function readThrowMessage(node: t.ThrowStatement): string | undefined {
  const argument = node.argument;

  // throw new Error('Employee name is required')
  if (t.isNewExpression(argument) && argument.arguments.length) {
    return readStringish(argument.arguments[0]);
  }
  if (t.isCallExpression(argument) && argument.arguments.length) {
    return readStringish(argument.arguments[0]);
  }
  return readStringish(argument);
}

/** setError('Name is required') / return res.status(400).json({ message }) */
function findErrorAssignmentMessage(node: t.Node): string | undefined {
  const statements = t.isBlockStatement(node) ? node.body : [node];

  for (const statement of statements) {
    const expression = t.isExpressionStatement(statement)
      ? statement.expression
      : t.isReturnStatement(statement)
        ? statement.argument
        : undefined;
    if (!expression) continue;

    if (t.isCallExpression(expression)) {
      const callee = expression.callee;
      const calleeName = t.isIdentifier(callee)
        ? callee.name
        : t.isMemberExpression(callee) && t.isIdentifier(callee.property)
          ? callee.property.name
          : undefined;

      if (calleeName && /^(?:setError|setErrors|addError|json|send|reject)$/i.test(calleeName)) {
        for (const argument of expression.arguments) {
          const direct = readStringish(argument);
          if (direct) return direct;

          const nested =
            findObjectProperty(argument, 'message') ??
            findObjectProperty(argument, 'error') ??
            findObjectProperty(argument, 'detail');
          const nestedString = nested ? readStringish(nested) : undefined;
          if (nestedString) return nestedString;
        }
      }
    }
  }
  return undefined;
}

/** Which field a guard condition is about, e.g. `!employee.name` -> 'name'. */
function inferGuardedField(test: t.Node): string | undefined {
  if (t.isUnaryExpression(test) && test.operator === '!') return inferGuardedField(test.argument);

  if (t.isMemberExpression(test) && t.isIdentifier(test.property)) return test.property.name;
  if (t.isIdentifier(test)) return test.name;

  if (t.isBinaryExpression(test) || t.isLogicalExpression(test)) {
    return inferGuardedField(test.left as t.Node) ?? inferGuardedField(test.right);
  }

  if (t.isCallExpression(test)) {
    const callee = test.callee;
    if (t.isMemberExpression(callee)) return inferGuardedField(callee.object);
  }
  return undefined;
}

function inferValidationKind(test: t.Node, message: string): ValidationKind {
  const lower = message.toLowerCase();

  if (/\brequired\b|\bmissing\b|cannot be empty|must be provided/.test(lower)) return 'required';
  if (/\bemail\b|\bformat\b|\bvalid\b|\bpattern\b|\bmatch/.test(lower)) return 'format';
  if (/\blength\b|\bcharacters\b|\btoo long\b|\btoo short\b/.test(lower)) return 'length';
  if (/\balready exists\b|\bduplicate\b|\btaken\b|\bunique\b/.test(lower)) return 'uniqueness';
  if (/\bmust be (?:greater|less|at least|at most|between)\b|\brange\b/.test(lower)) return 'range';
  if (/\bmust be one of\b|\binvalid (?:type|option|choice|status)\b/.test(lower)) return 'enum';

  if (t.isUnaryExpression(test) && test.operator === '!') return 'required';
  if (t.isBinaryExpression(test) && ['<', '>', '<=', '>='].includes(test.operator)) return 'range';
  if (t.isBinaryExpression(test) && ['===', '!==', '==', '!='].includes(test.operator)) return 'comparison';

  return 'custom';
}

/** Numeric bounds in a guard, e.g. `name.length > 100` -> { '>': 100 }. */
function extractComparisonParams(test: t.Node): Record<string, number> | undefined {
  if (!t.isBinaryExpression(test)) return undefined;
  if (!['<', '>', '<=', '>='].includes(test.operator)) return undefined;

  const right = test.right;
  if (!t.isNumericLiteral(right)) return undefined;

  return { [test.operator]: right.value };
}

function inferSchemaFieldName(path: NodePath<t.CallExpression>): string | undefined {
  // Walk out to the object property that owns this schema chain.
  const property = path.findParent((p) => p.isObjectProperty());
  if (property?.isObjectProperty()) {
    const key = property.node.key;
    if (t.isIdentifier(key)) return key.name;
    if (t.isStringLiteral(key)) return key.value;
  }
  return undefined;
}

function memberChainRoot(node: t.Node): string | undefined {
  let current: t.Node = node;

  while (t.isMemberExpression(current) || t.isCallExpression(current)) {
    current = t.isMemberExpression(current) ? current.object : current.callee;
  }
  return t.isIdentifier(current) ? current.name : undefined;
}

function isHttpClientName(name: string, importedFrom: Map<string, string>): boolean {
  if (/^(?:axios|http|https|api|client|apiClient|httpClient|request)$/i.test(name)) return true;
  const source = importedFrom.get(name);
  return Boolean(source && /axios|ky|got|superagent|node-fetch|undici/i.test(source));
}

function isRouterName(name: string, importedFrom: Map<string, string>): boolean {
  if (/^(?:app|router|server|api|route|routes)$/i.test(name)) return true;
  const source = importedFrom.get(name);
  return Boolean(source && /express|koa|fastify|hapi/i.test(source));
}

function parameterName(param: t.Node, index: number): string {
  if (t.isIdentifier(param)) return param.name;
  if (t.isAssignmentPattern(param) && t.isIdentifier(param.left)) return param.left.name;
  if (t.isRestElement(param) && t.isIdentifier(param.argument)) return `...${param.argument.name}`;
  if (t.isObjectPattern(param)) {
    const keys = param.properties
      .filter((p): p is t.ObjectProperty => t.isObjectProperty(p) && t.isIdentifier(p.key))
      .map((p) => (p.key as t.Identifier).name);
    return `{ ${keys.join(', ')} }`;
  }
  if (t.isArrayPattern(param)) return `[…]`;
  return `arg${index}`;
}

function inferAssignedName(path: NodePath): string | undefined {
  const parent = path.parent;

  if (t.isVariableDeclarator(parent) && t.isIdentifier(parent.id)) return parent.id.name;
  if (t.isObjectProperty(parent) && t.isIdentifier(parent.key)) return parent.key.name;
  if (t.isAssignmentExpression(parent)) {
    if (t.isIdentifier(parent.left)) return parent.left.name;
    if (t.isMemberExpression(parent.left) && t.isIdentifier(parent.left.property)) {
      return parent.left.property.name;
    }
  }
  if (t.isClassProperty(parent) && t.isIdentifier(parent.key)) return parent.key.name;
  return undefined;
}

function inferFunctionKind(name: string, path: NodePath): FunctionSymbol['kind'] {
  // A capitalised function returning JSX is a component.
  if (/^[A-Z]/.test(name)) {
    let returnsJsx = false;
    path.traverse({
      JSXElement() {
        returnsJsx = true;
      },
    });
    if (returnsJsx) return 'component';
  }

  if (/^(?:handle|on)[A-Z]/.test(name)) return 'handler';
  if (t.isArrowFunctionExpression(path.node)) return 'arrow';
  if (t.isClassMethod(path.node)) return 'method';
  return 'function';
}

function inferClassKind(name: string, superClass?: string): ClassSymbol['kind'] {
  const haystack = `${name} ${superClass ?? ''}`;

  if (/Controller$/i.test(name)) return 'controller';
  if (/Service$/i.test(name)) return 'service';
  if (/Repository$|Repo$|Dao$/i.test(name)) return 'repository';
  if (/Model$|Entity$/i.test(name)) return 'model';
  if (/Component$/i.test(name) || /React\.Component|Component/.test(haystack)) return 'component';
  return 'class';
}

function isExported(path: NodePath): boolean {
  return Boolean(
    path.findParent((p) => p.isExportNamedDeclaration() || p.isExportDefaultDeclaration()),
  );
}

function findEnclosingFunctionName(path: NodePath): string | undefined {
  const fn = path.getFunctionParent();
  if (!fn) return undefined;

  if (fn.isFunctionDeclaration() && fn.node.id) return fn.node.id.name;
  if (fn.isClassMethod() && t.isIdentifier(fn.node.key)) return fn.node.key.name;
  return inferAssignedName(fn);
}

function findEnclosingComponentName(path: NodePath): string | undefined {
  let current: NodePath | null = path;

  while (current) {
    const fn: NodePath | null = current.getFunctionParent();
    if (!fn) break;

    const name =
      fn.isFunctionDeclaration() && fn.node.id
        ? fn.node.id.name
        : fn.isClassMethod() && t.isIdentifier(fn.node.key)
          ? fn.node.key.name
          : inferAssignedName(fn);

    if (name && /^[A-Z]/.test(name)) return name;
    current = fn.parentPath;
  }

  return findEnclosingClassName(path);
}

function findEnclosingClassName(path: NodePath): string | undefined {
  const classPath = path.findParent((p) => p.isClassDeclaration() || p.isClassExpression());
  if (classPath?.isClassDeclaration() && classPath.node.id) return classPath.node.id.name;
  return undefined;
}

function findEnclosingFormName(path: NodePath<t.JSXElement>): string | undefined {
  const form = path.findParent(
    (p) =>
      p.isJSXElement() &&
      t.isJSXIdentifier(p.node.openingElement.name) &&
      /^(?:form|Form)$/.test(p.node.openingElement.name.name),
  );
  if (!form?.isJSXElement()) return undefined;

  const attributes = readJsxAttributes(form.node.openingElement);
  return attributes.name ?? attributes.id ?? 'form';
}

function collectCallNames(path: NodePath): string[] {
  const names = new Set<string>();

  path.traverse({
    CallExpression(inner) {
      const callee = inner.node.callee;
      if (t.isIdentifier(callee)) names.add(callee.name);
      else if (t.isMemberExpression(callee) && t.isIdentifier(callee.property)) {
        const object = t.isIdentifier(callee.object) ? `${callee.object.name}.` : '';
        names.add(`${object}${callee.property.name}`);
      }
    },
  });

  return [...names].slice(0, 50);
}

function numeric(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function capitalize(value: string): string {
  return value.charAt(0).toUpperCase() + value.slice(1);
}
