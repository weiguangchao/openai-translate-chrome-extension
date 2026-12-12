import path from 'node:path';
import { fileURLToPath } from 'node:url';
import tsPlugin from '@typescript-eslint/eslint-plugin';
import tsParser from '@typescript-eslint/parser';
import ts from 'typescript';

const repository = path.dirname(fileURLToPath(import.meta.url));

const noComments = {
  meta: {
    type: 'problem',
    schema: [],
    messages: {
      unexpected: 'Comments are not allowed in TypeScript code.',
    },
  },
  create(context) {
    return {
      Program() {
        for (const comment of context.sourceCode.getAllComments()) {
          context.report({ loc: comment.loc, messageId: 'unexpected' });
        }
      },
    };
  },
};

const networkGlobals = new Set([
  'fetch',
  'XMLHttpRequest',
  'WebSocket',
  'EventSource',
  'sendBeacon',
]);

const providerTransport = {
  meta: {
    type: 'problem',
    schema: [],
    messages: {
      bypass:
        'Provider POST must use src/shared/provider/transport.ts; retries also consume a send slot.',
      computed: 'Use a literal property name so network calls can be checked.',
    },
  },
  create(context) {
    return {
      Identifier(node) {
        if (!networkGlobals.has(node.name)) return;
        const parent = node.parent;
        if (parent.type === 'Property' && parent.key === node && !parent.computed) return;
        if (parent.type === 'ImportSpecifier' || parent.type === 'TSPropertySignature') return;
        if (
          parent.type === 'MemberExpression' &&
          parent.property === node &&
          !parent.computed &&
          !['fetch', 'sendBeacon'].includes(node.name)
        )
          return;
        context.report({ node, messageId: 'bypass' });
      },
      MemberExpression(node) {
        if (!node.computed) return;
        if (node.property.type === 'Literal' && networkGlobals.has(node.property.value))
          context.report({ node, messageId: 'bypass' });
        else if (
          node.object.type === 'Identifier' &&
          ['globalThis', 'window', 'self'].includes(node.object.name) &&
          node.property.type !== 'Literal'
        )
          context.report({ node, messageId: 'computed' });
      },
    };
  },
};

const storageWriters = {
  meta: {
    type: 'problem',
    schema: [],
    messages: {
      write:
        'Settings are written only by saveSettings in src/shared/storage.ts, which encrypts the API key. Keep other storage writes in src/shared/storage.ts, src/shared/token-usage.ts or src/extension/translation-store.ts.',
    },
  },
  create(context) {
    return {
      "CallExpression[callee.type='MemberExpression']"(node) {
        const method = node.callee.property.name;
        const target = context.sourceCode.getText(node.callee.object);
        if (
          /^chrome\.storage\.(local|session|sync)$/.test(target) &&
          ['set', 'remove', 'clear'].includes(method)
        )
          context.report({ node, messageId: 'write' });
        if (
          /(^|\.)localStorage$/.test(target) &&
          ['setItem', 'removeItem', 'clear'].includes(method)
        )
          context.report({ node, messageId: 'write' });
      },
    };
  },
};

const cjk = /[㐀-鿿]/;

function copyName(node) {
  if (node.type === 'Identifier') return /(^message$|Message$)/.test(node.name) ? node.name : null;
  if (node.type === 'MemberExpression' && !node.computed && node.property.type === 'Identifier')
    return ['message', 'textContent', 'innerText'].includes(node.property.name)
      ? `.${node.property.name}`
      : null;
  if (node.type === 'Literal' && typeof node.value === 'string' && cjk.test(node.value))
    return `'${node.value}'`;
  return null;
}

function rewritesSameNode(node, sourceCode) {
  const statement = node.parent;
  if (statement?.type !== 'IfStatement' || statement.test !== node || node.operator !== '!==')
    return false;
  const body =
    statement.consequent.type === 'BlockStatement' && statement.consequent.body.length === 1
      ? statement.consequent.body[0]
      : statement.consequent;
  const assignment = body.type === 'ExpressionStatement' ? body.expression : null;
  return (
    assignment?.type === 'AssignmentExpression' &&
    sourceCode.getText(assignment.left) === sourceCode.getText(node.left) &&
    sourceCode.getText(assignment.right) === sourceCode.getText(node.right)
  );
}

const typedOutcomes = {
  meta: {
    type: 'problem',
    schema: [],
    messages: {
      compare:
        "Don't decide state by comparing {{name}}. Carry the outcome as a typed kind: TranslateFailure in src/shared/provider-error.ts across messages, TranslationLine in src/core/overlay.ts for what a caption shows.",
      dom: "Don't read {{name}} back as state. CaptionTranslator owns what a caption shows; keep the state in its TranslationLine.",
    },
  },
  create(context) {
    const sourceCode = context.sourceCode;
    const copyConstants = new Set();
    return {
      'Program > VariableDeclaration > VariableDeclarator, Program > ExportNamedDeclaration > VariableDeclaration > VariableDeclarator'(
        node,
      ) {
        if (
          node.id.type === 'Identifier' &&
          node.init?.type === 'Literal' &&
          typeof node.init.value === 'string' &&
          cjk.test(node.init.value)
        )
          copyConstants.add(node.id.name);
      },
      BinaryExpression(node) {
        if (!['===', '!==', '==', '!='].includes(node.operator)) return;
        if (rewritesSameNode(node, sourceCode)) return;
        for (const side of [node.left, node.right]) {
          const name =
            copyName(side) ??
            (side.type === 'Identifier' && copyConstants.has(side.name) ? side.name : null);
          if (name) {
            context.report({ node, messageId: 'compare', data: { name } });
            return;
          }
        }
      },
      SwitchStatement(node) {
        const name = copyName(node.discriminant);
        if (name) context.report({ node, messageId: 'compare', data: { name } });
      },
      "CallExpression[callee.property.name='contains'][callee.object.property.name='classList']"(
        node,
      ) {
        context.report({ node, messageId: 'dom', data: { name: 'classList' } });
      },
    };
  },
};

const writeOnlyOverlay = {
  meta: {
    type: 'problem',
    schema: [],
    messages: {
      state:
        'SubtitleOverlay only renders. {{member}} exposes state; keep it in CaptionTranslator or CaptionController and pass it to render() or mount().',
    },
  },
  create(context) {
    return {
      'ClassDeclaration[id.name="SubtitleOverlay"] > ClassBody > *'(node) {
        if (node.type === 'StaticBlock') return;
        const name = node.key?.name ?? node.key?.value ?? '?';
        if (node.key?.type === 'PrivateIdentifier' || node.accessibility === 'private') return;
        if (node.type === 'PropertyDefinition' || node.type === 'AccessorProperty')
          return context.report({ node, messageId: 'state', data: { member: name } });
        if (node.type === 'MethodDefinition' && (node.kind === 'get' || node.kind === 'set'))
          return context.report({ node, messageId: 'state', data: { member: name } });
        if (node.type === 'MethodDefinition' && node.kind === 'method') {
          if (name === 'showsIn') return;
          const returns = node.value.returnType?.typeAnnotation?.type;
          if (returns && returns !== 'TSVoidKeyword')
            context.report({ node, messageId: 'state', data: { member: name } });
        }
      },
    };
  },
};

const tuningHome = {
  meta: {
    type: 'problem',
    schema: [{ type: 'array', items: { type: 'string' } }],
    messages: {
      home: '{{name}} is a named number outside src/shared/tuning.ts. Put numbers that shape playback, Provider traffic or what a caption shows in src/shared/tuning.ts.',
    },
  },
  create(context) {
    const existing = new Set(context.options[0] ?? []);
    const numeric = (node) =>
      node?.type === 'Literal'
        ? typeof node.value === 'number'
        : node?.type === 'UnaryExpression'
          ? numeric(node.argument)
          : node?.type === 'BinaryExpression'
            ? numeric(node.left) || numeric(node.right)
            : false;
    return {
      'Program > VariableDeclaration > VariableDeclarator, Program > ExportNamedDeclaration > VariableDeclaration > VariableDeclarator'(
        node,
      ) {
        if (node.parent.kind !== 'const' || node.id.type !== 'Identifier') return;
        if (numeric(node.init) && !existing.has(node.id.name))
          context.report({ node, messageId: 'home', data: { name: node.id.name } });
      },
    };
  },
};

const dependencyBoundaries = {
  meta: {
    type: 'problem',
    schema: [],
    messages: {
      boundary:
        'Use src/core/platform.ts for platform adapters and src/core/sentences.ts for shared subtitle semantics; dependencies flow platforms → core → shared and platforms never import each other.',
      dynamic: 'Use a literal module path so subtitle dependency boundaries can be checked.',
    },
  },
  create(context) {
    const root = path.join(repository, 'src');
    const relative = (filename) => path.relative(root, filename).split(path.sep);
    const [layer, platform] = relative(context.filename);
    const forbidden = {
      shared: ['core', 'platforms', 'extension', 'ui'],
      core: ['platforms', 'extension', 'ui'],
      extension: ['core', 'platforms', 'ui'],
      platforms: ['extension', 'ui'],
      ui: ['core', 'platforms', 'extension'],
      'main.tsx': ['core', 'platforms', 'extension'],
    }[layer];
    if (!forbidden) return {};
    function check(source) {
      if (!source || typeof source.value !== 'string') {
        if (source) context.report({ node: source, messageId: 'dynamic' });
        return;
      }
      const specifier = source.value;
      if (!specifier.startsWith('.') && !specifier.startsWith('/') && !specifier.startsWith('src/'))
        return;
      const resolved = specifier.startsWith('src/')
        ? path.join(repository, specifier)
        : path.resolve(path.dirname(context.filename), specifier);
      const [target, targetPlatform] = relative(resolved);
      if (
        forbidden.includes(target) ||
        (layer === 'platforms' && target === 'platforms' && targetPlatform !== platform)
      )
        context.report({ node: source, messageId: 'boundary' });
    }
    return {
      ImportDeclaration: (node) => check(node.source),
      ExportNamedDeclaration: (node) => {
        if (node.source) check(node.source);
      },
      ExportAllDeclaration: (node) => check(node.source),
      ImportExpression: (node) => check(node.source),
      TSImportType: (node) => check(node.source),
      TSExternalModuleReference: (node) => check(node.expression),
      CallExpression: (node) => {
        if (node.callee.name === 'require') check(node.arguments[0]);
      },
    };
  },
};

const finiteTypeFlags =
  ts.TypeFlags.Null |
  ts.TypeFlags.Undefined |
  ts.TypeFlags.BooleanLiteral |
  ts.TypeFlags.UniqueESSymbol |
  ts.TypeFlags.Void;

function isFiniteUnion(type) {
  return (
    type.isUnion() &&
    type.types.length > 0 &&
    type.types.every((member) => member.isLiteral() || (member.flags & finiteTypeFlags) !== 0)
  );
}

function hasNeverExhaustiveBinding(statements) {
  for (const statement of statements) {
    if (statement.type === 'BlockStatement' && hasNeverExhaustiveBinding(statement.body))
      return true;
    if (statement.type !== 'VariableDeclaration') continue;
    for (const declarator of statement.declarations) {
      if (declarator.id.typeAnnotation?.typeAnnotation?.type === 'TSNeverKeyword') return true;
    }
  }
  return false;
}

const exhaustiveSwitch = {
  meta: {
    type: 'problem',
    schema: [],
    messages: {
      missingDefault:
        'Add a default arm with `const _exhaustive: never = ...` so the compiler errors when a new variant is added.',
      missingNever:
        'Assign the switched value to a `never`-typed local in the default arm (e.g. `const _exhaustive: never = value;`) so the compiler enforces exhaustiveness.',
    },
  },
  create(context) {
    const services = context.sourceCode.parserServices;
    if (!services?.program) return {};
    const checker = services.program.getTypeChecker();
    return {
      SwitchStatement(node) {
        const tsNode = services.esTreeNodeToTSNodeMap.get(node.discriminant);
        if (!tsNode) return;
        const type = checker.getTypeAtLocation(tsNode);
        if (!isFiniteUnion(type)) return;
        const defaultCase = node.cases.find((item) => item.test === null);
        if (!defaultCase) {
          context.report({ node, messageId: 'missingDefault' });
          return;
        }
        if (!hasNeverExhaustiveBinding(defaultCase.consequent))
          context.report({ node: defaultCase, messageId: 'missingNever' });
      },
    };
  },
};

function guardOwner(predicate) {
  let current = predicate.parent;
  while (current) {
    if (
      current.type === 'FunctionDeclaration' ||
      current.type === 'FunctionExpression' ||
      current.type === 'ArrowFunctionExpression'
    )
      return current;
    current = current.parent;
  }
  return null;
}

function guardName(fn) {
  if (fn.id?.name) return fn.id.name;
  const parent = fn.parent;
  if (parent?.type === 'VariableDeclarator' && parent.id.type === 'Identifier')
    return parent.id.name;
  if (
    (parent?.type === 'MethodDefinition' || parent?.type === 'Property') &&
    !parent.computed &&
    parent.key.type === 'Identifier'
  )
    return parent.key.name;
  return null;
}

function collectReturns(node, returns, state) {
  if (!node || typeof node !== 'object') return;
  if (
    node.type === 'FunctionDeclaration' ||
    node.type === 'FunctionExpression' ||
    node.type === 'ArrowFunctionExpression'
  )
    return;
  if (node.type === 'ThrowStatement') {
    state.throws = true;
    return;
  }
  if (node.type === 'ReturnStatement') {
    returns.push(node.argument);
    return;
  }
  for (const [key, value] of Object.entries(node)) {
    if (key === 'parent' || !value) continue;
    if (Array.isArray(value)) {
      for (const item of value) collectReturns(item, returns, state);
    } else if (typeof value.type === 'string') {
      collectReturns(value, returns, state);
    }
  }
}

function referencesIdentifier(node, targetName) {
  if (!node || typeof node !== 'object') return false;
  if (node.type === 'Identifier') {
    const parent = node.parent;
    if (parent?.type === 'MemberExpression' && parent.property === node && !parent.computed)
      return false;
    if (parent?.type === 'Property' && parent.key === node && !parent.computed) return false;
    if (parent?.type === 'TSTypePredicate') return false;
    return node.name === targetName;
  }
  for (const [key, value] of Object.entries(node)) {
    if (key === 'parent' || !value) continue;
    if (Array.isArray(value)) {
      if (value.some((item) => referencesIdentifier(item, targetName))) return true;
    } else if (typeof value.type === 'string') {
      if (referencesIdentifier(value, targetName)) return true;
    }
  }
  return false;
}

const typeGuards = {
  meta: {
    type: 'problem',
    schema: [],
    messages: {
      naming:
        "Name type guard '{{name}}' with an isX or hasX prefix (or assertX for assertion guards).",
      trivial: 'Type guards must verify the claim at runtime; never return true unconditionally.',
      unusedParam:
        "Type guard does not inspect '{{param}}'; verify the value before narrowing its type.",
    },
  },
  create(context) {
    return {
      TSTypePredicate(node) {
        const fn = guardOwner(node);
        if (!fn) return;
        const name = guardName(fn);
        if (name) {
          const pattern = node.asserts ? /^assert[A-Z]/ : /^(is|has)[A-Z]/;
          if (!pattern.test(name))
            context.report({ node: fn, messageId: 'naming', data: { name } });
        }
        const body = fn.body;
        if (!body) return;
        if (!node.asserts) {
          if (body.type === 'Literal' && body.value === true) {
            context.report({ node: body, messageId: 'trivial' });
            return;
          }
          if (body.type === 'BlockStatement') {
            const returns = [];
            const state = { throws: false };
            for (const statement of body.body) collectReturns(statement, returns, state);
            if (
              !state.throws &&
              returns.length > 0 &&
              returns.every((arg) => arg?.type === 'Literal' && arg.value === true)
            ) {
              context.report({ node: body, messageId: 'trivial' });
              return;
            }
          }
        }
        if (node.parameterName.type === 'Identifier') {
          const param = node.parameterName.name;
          if (!referencesIdentifier(body, param))
            context.report({ node: fn, messageId: 'unusedParam', data: { param } });
        }
      },
    };
  },
};

const primitiveKeywords = new Set([
  'TSStringKeyword',
  'TSNumberKeyword',
  'TSBigIntKeyword',
  'TSSymbolKeyword',
]);

function inPrimitiveIntersection(node) {
  let current = node.parent;
  while (current) {
    if (current.type === 'TSIntersectionType')
      return current.types.some((member) => primitiveKeywords.has(member.type));
    if (current.type !== 'TSTypeLiteral') return false;
    current = current.parent;
  }
  return false;
}

const brandedTypes = {
  meta: {
    type: 'problem',
    schema: [],
    messages: {
      shape:
        "Brand primitives with `& { readonly __brand: 'Name' }` using a non-empty string literal.",
    },
  },
  create(context) {
    return {
      TSPropertySignature(node) {
        if (node.computed || node.key.type !== 'Identifier') return;
        const keyName = node.key.name;
        const looksLikeBrand =
          /^_+brand$/i.test(keyName) || (/^brand$/i.test(keyName) && inPrimitiveIntersection(node));
        if (!looksLikeBrand) return;
        const literal =
          node.typeAnnotation?.typeAnnotation?.type === 'TSLiteralType'
            ? node.typeAnnotation.typeAnnotation.literal
            : null;
        const valid =
          keyName === '__brand' &&
          node.readonly === true &&
          !node.optional &&
          literal?.type === 'Literal' &&
          typeof literal.value === 'string' &&
          literal.value.length > 0;
        if (!valid) context.report({ node, messageId: 'shape' });
      },
    };
  },
};

function resolvedLiteralValues(type) {
  if (type.isStringLiteral()) return new Set([JSON.stringify(type.value)]);
  if (type.isNumberLiteral()) return new Set([String(type.value)]);
  if ((type.flags & ts.TypeFlags.BooleanLiteral) !== 0)
    return new Set([type.intrinsicName ?? 'boolean']);
  if (type.isUnion()) {
    const values = new Set();
    for (const member of type.types) {
      const sub = resolvedLiteralValues(member);
      if (!sub) return null;
      for (const item of sub) values.add(item);
    }
    return values.size > 0 ? values : null;
  }
  return null;
}

function isProjectPlainObjectType(type, checker) {
  if (type.isIntersection())
    return (
      type.types.length > 0 && type.types.every((part) => isProjectPlainObjectType(part, checker))
    );
  if ((type.flags & ts.TypeFlags.Object) === 0) return false;
  if (checker.isArrayType(type) || checker.isTupleType(type)) return false;
  if (type.getCallSignatures().length > 0 || type.getConstructSignatures().length > 0) return false;
  if (type.isClass()) return false;
  const declarations = type.symbol?.declarations;
  if (
    declarations &&
    declarations.length > 0 &&
    declarations.every((d) => d.getSourceFile().isDeclarationFile)
  )
    return false;
  return true;
}

function resolvedVariantDiscriminants(type, checker, location) {
  const fields = new Map();
  for (const prop of checker.getPropertiesOfType(type)) {
    if ((prop.flags & ts.SymbolFlags.Optional) !== 0) continue;
    const propType = checker.getTypeOfSymbolAtLocation(prop, location);
    const values = resolvedLiteralValues(propType);
    if (values) fields.set(prop.getName(), values);
  }
  return fields;
}

const discriminatedUnion = {
  meta: {
    type: 'problem',
    schema: [],
    messages: {
      missing:
        "Model object union variants with a shared required literal discriminant (e.g. `kind`) whose values are disjoint so impossible states can't be represented.",
    },
  },
  create(context) {
    const services = context.sourceCode.parserServices;
    if (!services?.program) return {};
    const checker = services.program.getTypeChecker();
    return {
      TSUnionType(node) {
        if (node.parent?.type === 'TSUnionType') return;
        const tsUnion = services.esTreeNodeToTSNodeMap.get(node);
        if (!tsUnion) return;
        const memberTypes = new Set();
        for (const member of node.types) {
          if (member.type === 'TSNullKeyword' || member.type === 'TSUndefinedKeyword') continue;
          const tsMember = services.esTreeNodeToTSNodeMap.get(member);
          if (!tsMember) return;
          const resolved = checker.getTypeFromTypeNode(tsMember);
          const parts = resolved.isUnion() ? resolved.types : [resolved];
          for (const part of parts) {
            if (
              (part.flags &
                (ts.TypeFlags.Null |
                  ts.TypeFlags.Undefined |
                  ts.TypeFlags.Void |
                  ts.TypeFlags.Never)) !==
              0
            )
              continue;
            if (!isProjectPlainObjectType(part, checker)) return;
            memberTypes.add(part);
          }
        }
        if (memberTypes.size < 2) return;
        const maps = [...memberTypes].map((member) =>
          resolvedVariantDiscriminants(member, checker, tsUnion),
        );
        const candidates = [...maps[0].keys()];
        const hasValidDiscriminant = candidates.some((key) => {
          const seen = new Set();
          for (const map of maps) {
            const values = map.get(key);
            if (!values) return false;
            for (const value of values) {
              if (seen.has(value)) return false;
              seen.add(value);
            }
          }
          return true;
        });
        if (!hasValidDiscriminant) context.report({ node, messageId: 'missing' });
      },
    };
  },
};

function isInTypeContract(node) {
  let current = node.parent;
  while (current) {
    if (
      current.type === 'TSInterfaceDeclaration' ||
      current.type === 'TSTypeAliasDeclaration' ||
      current.type === 'PropertyDefinition' ||
      current.type === 'AccessorProperty'
    )
      return true;
    if (
      current.type === 'FunctionDeclaration' ||
      current.type === 'FunctionExpression' ||
      current.type === 'ArrowFunctionExpression' ||
      current.type === 'TSMethodSignature' ||
      current.type === 'TSFunctionType' ||
      current.type === 'TSCallSignatureDeclaration'
    ) {
      if (current.body && isDescendant(node, current.body)) return false;
      return true;
    }
    current = current.parent;
  }
  return false;
}

function isDescendant(node, ancestor) {
  let current = node;
  while (current) {
    if (current === ancestor) return true;
    current = current.parent;
  }
  return false;
}

function isUntypedDictionaryType(type, checker, seen = new Set()) {
  if (!type || seen.has(type)) return false;
  seen.add(type);
  if (type.isUnion() || type.isIntersection())
    return type.types.some((member) => isUntypedDictionaryType(member, checker, seen));
  const awaited = checker.getAwaitedType(type);
  if (awaited && awaited !== type && isUntypedDictionaryType(awaited, checker, seen)) return true;
  if ((type.flags & ts.TypeFlags.Object) === 0) return false;
  if (checker.isArrayType(type) || checker.isTupleType(type)) return false;
  if (type.getProperties().length > 0) return false;
  const indexType = type.getStringIndexType();
  return (
    indexType !== undefined && (indexType.flags & (ts.TypeFlags.Unknown | ts.TypeFlags.Any)) !== 0
  );
}

const noUntypedRecord = {
  meta: {
    type: 'problem',
    schema: [],
    messages: {
      untyped:
        "Parse external data into a named domain type at the boundary; don't pass Record<string, unknown> or unknown index signatures across internal types or function boundaries.",
    },
  },
  create(context) {
    const services = context.sourceCode.parserServices;
    const checker = services?.program?.getTypeChecker();
    function checkFunctionReturn(node) {
      if (!checker || node.returnType) return;
      const tsNode = services.esTreeNodeToTSNodeMap.get(node);
      if (!tsNode) return;
      const type = checker.getTypeAtLocation(tsNode);
      for (const sig of type.getCallSignatures()) {
        if (isUntypedDictionaryType(sig.getReturnType(), checker)) {
          context.report({ node, messageId: 'untyped' });
          return;
        }
      }
    }
    return {
      TSTypeReference(node) {
        if (node.typeName.type !== 'Identifier' || node.typeName.name !== 'Record') return;
        const args = node.typeArguments?.params;
        if (!args || args.length !== 2) return;
        const valueType = args[1].type;
        if (valueType !== 'TSUnknownKeyword' && valueType !== 'TSAnyKeyword') return;
        if (isInTypeContract(node)) context.report({ node, messageId: 'untyped' });
      },
      TSIndexSignature(node) {
        const valueType = node.typeAnnotation?.typeAnnotation?.type;
        if (valueType !== 'TSUnknownKeyword' && valueType !== 'TSAnyKeyword') return;
        if (isInTypeContract(node)) context.report({ node, messageId: 'untyped' });
      },
      TSMappedType(node) {
        if (!isInTypeContract(node)) return;
        if (checker) {
          const tsNode = services.esTreeNodeToTSNodeMap.get(node);
          if (tsNode && isUntypedDictionaryType(checker.getTypeFromTypeNode(tsNode), checker)) {
            context.report({ node, messageId: 'untyped' });
            return;
          }
        }
        const constraint = node.constraint ?? node.typeParameter?.constraint;
        const isWideKey =
          constraint?.type === 'TSStringKeyword' ||
          (constraint?.type === 'TSTypeReference' &&
            constraint.typeName.type === 'Identifier' &&
            constraint.typeName.name === 'PropertyKey');
        const valueType = node.typeAnnotation?.type;
        if (isWideKey && (valueType === 'TSUnknownKeyword' || valueType === 'TSAnyKeyword'))
          context.report({ node, messageId: 'untyped' });
      },
      FunctionDeclaration: checkFunctionReturn,
      FunctionExpression: checkFunctionReturn,
      ArrowFunctionExpression: checkFunctionReturn,
    };
  },
};

export default [
  { ignores: ['dist/**', 'coverage/**', '.artifacts/**'] },
  {
    files: ['**/*.{ts,tsx,mts,cts}'],
    languageOptions: {
      parser: tsParser,
      parserOptions: {
        projectService: true,
        tsconfigRootDir: repository,
      },
    },
    linterOptions: { noInlineConfig: true },
    plugins: {
      '@typescript-eslint': tsPlugin,
      local: {
        rules: {
          'no-comments': noComments,
          'provider-transport': providerTransport,
          'dependency-boundaries': dependencyBoundaries,
          'typed-outcomes': typedOutcomes,
          'write-only-overlay': writeOnlyOverlay,
          'tuning-home': tuningHome,
          'storage-writers': storageWriters,
          'exhaustive-switch': exhaustiveSwitch,
          'type-guards': typeGuards,
          'branded-types': brandedTypes,
          'discriminated-union': discriminatedUnion,
          'no-untyped-record': noUntypedRecord,
        },
      },
    },
    rules: {
      'local/no-comments': 'error',
      'local/exhaustive-switch': 'error',
      'local/type-guards': 'error',
      'local/branded-types': 'error',
      'local/discriminated-union': 'error',
      'local/no-untyped-record': 'error',
      'no-console': 'error',
      '@typescript-eslint/no-explicit-any': 'error',
      '@typescript-eslint/no-unsafe-assignment': 'error',
      '@typescript-eslint/no-unsafe-member-access': 'error',
      '@typescript-eslint/no-unsafe-call': 'error',
      '@typescript-eslint/no-unsafe-return': 'error',
      '@typescript-eslint/no-unsafe-argument': 'error',
      '@typescript-eslint/consistent-type-assertions': ['error', { assertionStyle: 'never' }],
      '@typescript-eslint/no-non-null-assertion': 'error',
      '@typescript-eslint/no-non-null-asserted-optional-chain': 'error',
      '@typescript-eslint/no-non-null-asserted-nullish-coalescing': 'error',
      '@typescript-eslint/switch-exhaustiveness-check': [
        'error',
        {
          considerDefaultExhaustiveForUnions: false,
          allowDefaultCaseForExhaustiveSwitch: true,
          requireDefaultForNonUnion: true,
        },
      ],
    },
  },
  {
    files: ['src/shared/trace.ts'],
    rules: {
      'no-console': ['error', { allow: ['debug'] }],
    },
  },
  {
    files: ['src/shared/**/*.ts', 'src/extension/**/*.ts', 'src/ui/**/*.{ts,tsx}'],
    ignores: ['src/shared/provider/transport.ts'],
    rules: { 'local/provider-transport': 'error' },
  },
  {
    files: ['src/**/*.{ts,tsx}'],
    ignores: [
      'src/shared/storage.ts',
      'src/shared/token-usage.ts',
      'src/extension/translation-store.ts',
    ],
    rules: { 'local/storage-writers': 'error' },
  },
  {
    files: ['src/**/*.ts', 'src/**/*.tsx'],
    rules: { 'local/dependency-boundaries': 'error' },
  },
  {
    files: ['src/core/**/*.ts', 'src/extension/**/*.ts', 'src/shared/**/*.ts'],
    rules: { 'local/typed-outcomes': 'error' },
  },
  {
    files: ['src/**/*.ts', 'src/**/*.tsx'],
    ignores: ['src/shared/tuning.ts'],
    rules: {
      'local/tuning-home': [
        'error',
        [
          'cueLimit',
          'cueTextLimit',
          'HEARTBEAT_MS',
          'translationCacheLimit',
          'minClauseColumns',
          'lineCost',
          'overflowCost',
          'balanceCost',
          'TRACE_TEXT_LIMIT',
        ],
      ],
    },
  },
  {
    files: ['src/core/overlay.ts'],
    rules: { 'local/write-only-overlay': 'error' },
  },
  {
    files: ['src/extension/**/*.ts'],
    ignores: ['src/extension/background.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              regex: '(^|/)shared/api(\\.ts)?$',
              importNames: ['translate'],
              message:
                'Caption queues must use translateCaptionBatch; free-text translation is only for connection checks.',
            },
          ],
        },
      ],
    },
  },
];
