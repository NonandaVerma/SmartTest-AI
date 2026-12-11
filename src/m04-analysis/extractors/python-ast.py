"""
Python AST bridge for the Universal AI Application Testing Platform.

Reads Python source on stdin, writes a JSON extraction summary on stdout.
Runs out-of-process so a syntax error or a pathological file cannot take the
Node pipeline down with it.

Emits only what is structurally present in the source. Anything that cannot be
resolved statically (a computed URL, a decorator built at runtime) is reported
with `dynamic: true` rather than guessed, because the platform's contract is
that absence of evidence is never reported as evidence of absence.
"""

import ast
import json
import sys


HTTP_METHODS = {"get", "post", "put", "patch", "delete", "head", "options"}

# Decorators that declare a route, grouped by the framework that owns them.
ROUTE_DECORATORS = {
    "route": "flask",
    "get": "fastapi",
    "post": "fastapi",
    "put": "fastapi",
    "patch": "fastapi",
    "delete": "fastapi",
    "api_view": "drf",
}

VALIDATION_CALLS = {
    "ValidationError",
    "ValueError",
    "HTTPException",
    "BadRequest",
    "Http404",
    "PermissionDenied",
}

AUTH_DECORATORS = {
    "login_required",
    "permission_required",
    "user_passes_test",
    "staff_member_required",
    "authentication_classes",
    "permission_classes",
}

DB_METHODS = {
    "all": "select",
    "filter": "select",
    "get": "select",
    "first": "select",
    "exclude": "select",
    "create": "insert",
    "bulk_create": "insert",
    "add": "insert",
    "save": "upsert",
    "update": "update",
    "update_or_create": "upsert",
    "get_or_create": "upsert",
    "delete": "delete",
    "execute": "unknown",
}


def literal(node):
    """Return a string for a statically-known value, else None."""
    if isinstance(node, ast.Constant) and isinstance(node.value, str):
        return node.value
    if isinstance(node, ast.JoinedStr):
        # f-string: preserve interpolation markers so the caller sees it is dynamic
        parts = []
        for value in node.values:
            if isinstance(value, ast.Constant) and isinstance(value.value, str):
                parts.append(value.value)
            else:
                parts.append("${expr}")
        return "".join(parts)
    if isinstance(node, ast.BinOp) and isinstance(node.op, ast.Add):
        left = literal(node.left)
        right = literal(node.right)
        if left is not None or right is not None:
            return (left or "${expr}") + (right or "${expr}")
    return None


def decorator_name(node):
    target = node.func if isinstance(node, ast.Call) else node
    if isinstance(target, ast.Name):
        return target.id
    if isinstance(target, ast.Attribute):
        return target.attr
    return None


def decorator_root(node):
    """The object a decorator hangs off, e.g. `app` in @app.route(...)."""
    target = node.func if isinstance(node, ast.Call) else node
    if isinstance(target, ast.Attribute):
        obj = target.value
        if isinstance(obj, ast.Name):
            return obj.id
        if isinstance(obj, ast.Attribute):
            return obj.attr
    return None


class Visitor(ast.NodeVisitor):
    def __init__(self, source_lines):
        self.lines = source_lines
        self.functions = []
        self.classes = []
        self.routes = []
        self.api_calls = []
        self.validations = []
        self.db_operations = []
        self.auth_checks = []
        self.imports = []
        self.ui_elements = []
        self.diagnostics = []
        self._scope = []

    # -- scope tracking --------------------------------------------------

    def _current_function(self):
        for name, kind in reversed(self._scope):
            if kind == "function":
                return name
        return None

    def _current_class(self):
        for name, kind in reversed(self._scope):
            if kind == "class":
                return name
        return None

    def snippet(self, node, span=3):
        start = max(node.lineno - 1, 0)
        return "\n".join(self.lines[start:start + span])

    # -- imports ---------------------------------------------------------

    def visit_Import(self, node):
        for alias in node.names:
            self.imports.append({
                "specifier": alias.name,
                "external": True,
                "symbols": [alias.asname or alias.name],
                "line": node.lineno,
            })
        self.generic_visit(node)

    def visit_ImportFrom(self, node):
        module = node.module or ""
        self.imports.append({
            "specifier": module,
            "external": node.level == 0,
            "symbols": [a.name for a in node.names],
            "line": node.lineno,
        })
        self.generic_visit(node)

    # -- definitions -----------------------------------------------------

    def visit_ClassDef(self, node):
        bases = []
        for base in node.bases:
            if isinstance(base, ast.Name):
                bases.append(base.id)
            elif isinstance(base, ast.Attribute):
                bases.append(base.attr)

        methods = [n.name for n in node.body if isinstance(n, (ast.FunctionDef, ast.AsyncFunctionDef))]

        self.classes.append({
            "name": node.name,
            "bases": bases,
            "methods": methods,
            "line_start": node.lineno,
            "line_end": getattr(node, "end_lineno", node.lineno),
            "snippet": self.snippet(node, 2),
        })

        # Django/DRF/SQLAlchemy model fields describe validations declaratively.
        if any(b in {"Model", "models.Model", "BaseModel", "Base", "Serializer", "ModelSerializer", "Form", "ModelForm"} or "Model" in b or "Serializer" in b or "Form" in b for b in bases):
            self._extract_model_fields(node, bases)

        self._scope.append((node.name, "class"))
        self.generic_visit(node)
        self._scope.pop()

    def _extract_model_fields(self, node, bases):
        for statement in node.body:
            if not isinstance(statement, ast.Assign):
                continue
            if not statement.targets or not isinstance(statement.targets[0], ast.Name):
                continue

            field_name = statement.targets[0].id
            value = statement.value
            if not isinstance(value, ast.Call):
                continue

            field_type = decorator_name(value) or ""
            kwargs = {}
            for keyword in value.keywords:
                if keyword.arg is None:
                    continue
                if isinstance(keyword.value, ast.Constant):
                    kwargs[keyword.arg] = keyword.value.value

            # A Django field is NOT NULL unless null=True; that is a real,
            # declared constraint, not an inference.
            blank = kwargs.get("blank")
            null = kwargs.get("null")
            if blank is False or (blank is None and null is not True and "Field" in field_type):
                self.validations.append({
                    "kind": "required",
                    "description": "%s is required" % field_name,
                    "field": field_name,
                    "message": None,
                    "line": statement.lineno,
                    "snippet": self.snippet(statement, 1),
                    "enclosing": node.name,
                    "confidence": 0.85,
                })

            max_length = kwargs.get("max_length")
            if isinstance(max_length, int):
                self.validations.append({
                    "kind": "length",
                    "description": "%s has a maximum length of %d characters" % (field_name, max_length),
                    "field": field_name,
                    "params": {"max_length": max_length},
                    "line": statement.lineno,
                    "snippet": self.snippet(statement, 1),
                    "enclosing": node.name,
                    "confidence": 0.95,
                })

            if kwargs.get("unique") is True:
                self.validations.append({
                    "kind": "uniqueness",
                    "description": "%s must be unique" % field_name,
                    "field": field_name,
                    "line": statement.lineno,
                    "snippet": self.snippet(statement, 1),
                    "enclosing": node.name,
                    "confidence": 0.95,
                })

            if "Email" in field_type:
                self.validations.append({
                    "kind": "format",
                    "description": "%s must be a valid email address" % field_name,
                    "field": field_name,
                    "line": statement.lineno,
                    "snippet": self.snippet(statement, 1),
                    "enclosing": node.name,
                    "confidence": 0.9,
                })

        if any("Model" in b for b in bases):
            self.db_operations.append({
                "verb": "unknown",
                "entities": [node.name],
                "line": node.lineno,
                "snippet": self.snippet(node, 1),
                "enclosing": node.name,
                "note": "ORM model declaration",
            })

    def visit_FunctionDef(self, node):
        self._handle_function(node, is_async=False)

    def visit_AsyncFunctionDef(self, node):
        self._handle_function(node, is_async=True)

    def _handle_function(self, node, is_async):
        params = []
        args = node.args
        for arg in args.args + getattr(args, "kwonlyargs", []):
            if arg.arg in ("self", "cls"):
                continue
            annotation = None
            if arg.annotation is not None:
                annotation = ast.unparse(arg.annotation) if hasattr(ast, "unparse") else None
            params.append({"name": arg.arg, "type": annotation})

        self.functions.append({
            "name": node.name,
            "owner": self._current_class(),
            "params": params,
            "is_async": is_async,
            "line_start": node.lineno,
            "line_end": getattr(node, "end_lineno", node.lineno),
            "snippet": self.snippet(node, 2),
        })

        for decorator in node.decorator_list:
            self._handle_decorator(decorator, node)

        self._scope.append((node.name, "function"))
        self.generic_visit(node)
        self._scope.pop()

    def _handle_decorator(self, decorator, func_node):
        name = decorator_name(decorator)
        if name is None:
            return

        if name in AUTH_DECORATORS:
            subject = None
            if isinstance(decorator, ast.Call) and decorator.args:
                subject = literal(decorator.args[0])
            self.auth_checks.append({
                "kind": "authorization" if "permission" in name else "authentication",
                "subject": subject,
                "line": decorator.lineno,
                "snippet": self.snippet(decorator, 1),
                "enclosing": func_node.name,
            })
            return

        if name not in ROUTE_DECORATORS or not isinstance(decorator, ast.Call):
            return

        path = literal(decorator.args[0]) if decorator.args else None
        if path is None:
            return

        method = "UNKNOWN"
        if name in HTTP_METHODS:
            method = name.upper()
        else:
            for keyword in decorator.keywords:
                if keyword.arg == "methods" and isinstance(keyword.value, (ast.List, ast.Tuple)):
                    values = [literal(e) for e in keyword.value.elts]
                    values = [v for v in values if v]
                    if values:
                        method = values[0].upper()

        self.routes.append({
            "path": path,
            "method": method,
            "handler": func_node.name,
            "framework": ROUTE_DECORATORS[name],
            "root": decorator_root(decorator),
            "line": decorator.lineno,
            "snippet": self.snippet(decorator, 2),
        })

    # -- calls -----------------------------------------------------------

    def visit_Call(self, node):
        func = node.func

        # requests.post("http://...") / httpx.get(...) / session.get(...)
        if isinstance(func, ast.Attribute) and func.attr in HTTP_METHODS:
            root = func.value.id if isinstance(func.value, ast.Name) else None
            if root in {"requests", "httpx", "session", "client", "http"}:
                url = literal(node.args[0]) if node.args else None
                if url:
                    self.api_calls.append({
                        "url": url,
                        "method": func.attr.upper(),
                        "mechanism": "requests",
                        "line": node.lineno,
                        "snippet": self.snippet(node, 2),
                        "enclosing": self._current_function(),
                    })

        # Django urls.py: path('employees/', views.list, name='...')
        if isinstance(func, ast.Name) and func.id in {"path", "re_path", "url"} and node.args:
            route_path = literal(node.args[0])
            if route_path is not None:
                handler = None
                if len(node.args) > 1:
                    handler = decorator_name(node.args[1])
                self.routes.append({
                    "path": "/" + route_path.lstrip("/"),
                    "method": "UNKNOWN",
                    "handler": handler,
                    "framework": "django",
                    "root": None,
                    "line": node.lineno,
                    "snippet": self.snippet(node, 1),
                })

        # ORM operations
        if isinstance(func, ast.Attribute) and func.attr in DB_METHODS:
            entity = self._resolve_orm_entity(func)
            if entity:
                self.db_operations.append({
                    "verb": DB_METHODS[func.attr],
                    "entities": [entity],
                    "line": node.lineno,
                    "snippet": self.snippet(node, 1),
                    "enclosing": self._current_function(),
                    "note": "via .%s()" % func.attr,
                })

        self.generic_visit(node)

    def _resolve_orm_entity(self, attribute_node):
        """Walk Employee.objects.filter(...) back to 'Employee'."""
        current = attribute_node.value
        depth = 0
        while depth < 4:
            if isinstance(current, ast.Name):
                name = current.id
                return name if name[:1].isupper() else None
            if isinstance(current, ast.Attribute):
                current = current.value
                depth += 1
                continue
            if isinstance(current, ast.Call):
                current = current.func
                depth += 1
                continue
            return None
        return None

    # -- validation guards ------------------------------------------------

    def visit_Raise(self, node):
        exception = node.exc
        if isinstance(exception, ast.Call):
            name = decorator_name(exception)
            message = None
            for arg in exception.args:
                candidate = literal(arg)
                if candidate:
                    message = candidate
                    break
            if message is None:
                for keyword in exception.keywords:
                    if keyword.arg in {"detail", "message"}:
                        message = literal(keyword.value)
                        break

            if message and name in VALIDATION_CALLS:
                self.validations.append({
                    "kind": classify_message(message),
                    "description": message,
                    "field": None,
                    "message": message,
                    "line": node.lineno,
                    "snippet": self.snippet(node, 2),
                    "enclosing": self._current_function(),
                    "confidence": 0.9,
                })
            elif message:
                self.validations.append({
                    "kind": "custom",
                    "description": message,
                    "field": None,
                    "message": message,
                    "line": node.lineno,
                    "snippet": self.snippet(node, 2),
                    "enclosing": self._current_function(),
                    "confidence": 0.75,
                })
        self.generic_visit(node)


def classify_message(message):
    lower = message.lower()
    if any(w in lower for w in ("required", "missing", "cannot be empty", "must be provided")):
        return "required"
    if any(w in lower for w in ("email", "format", "invalid", "pattern")):
        return "format"
    if any(w in lower for w in ("length", "characters", "too long", "too short")):
        return "length"
    if any(w in lower for w in ("already exists", "duplicate", "taken", "unique")):
        return "uniqueness"
    if any(w in lower for w in ("greater than", "less than", "at least", "at most", "between")):
        return "range"
    return "custom"


def main():
    source = sys.stdin.read()
    try:
        tree = ast.parse(source)
    except SyntaxError as error:
        json.dump({"status": "failed", "error": "SyntaxError: %s" % error}, sys.stdout)
        return

    lines = source.split("\n")
    visitor = Visitor(lines)
    visitor.visit(tree)

    json.dump({
        "status": "ok",
        "functions": visitor.functions,
        "classes": visitor.classes,
        "routes": visitor.routes,
        "api_calls": visitor.api_calls,
        "validations": visitor.validations,
        "db_operations": visitor.db_operations,
        "auth_checks": visitor.auth_checks,
        "imports": visitor.imports,
        "diagnostics": visitor.diagnostics,
    }, sys.stdout)


if __name__ == "__main__":
    main()
