import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { capabilityOf, extractDeclaredPackages, isReadablePackage } from './capabilities';

/**
 * Extraction used to assume one fixed vocabulary — an API call is `fetch`, a
 * required field is a `required` attribute — and silently found nothing when
 * a project disagreed. Measured on a real application: 62 files declare
 * validation through Vuelidate and the platform extracted 8 rules in total.
 *
 * These tests pin the mechanism that replaces the assumption: read what the
 * project DECLARES, and say plainly when a declared capability is one we
 * cannot read. The refusals matter as much as the detections — a capability
 * wrongly marked readable would reintroduce exactly the silent incompleteness
 * this exists to prevent.
 */

describe('capabilityOf', () => {
  it('recognises packages across ecosystems from one table', () => {
    // npm, CommandBox/ColdBox, PyPI and Maven in the same lookup.
    assert.equal(capabilityOf('axios')?.capability, 'http-client');
    assert.equal(capabilityOf('cbmongodb')?.capability, 'orm');
    assert.equal(capabilityOf('pydantic')?.capability, 'form-validation');
    assert.equal(capabilityOf('hibernate-validator')?.capability, 'form-validation');
  });

  it('is case-insensitive, since manifests disagree about casing', () => {
    assert.equal(capabilityOf('BCrypt')?.capability, 'auth');
    assert.equal(capabilityOf('bcrypt')?.capability, 'auth');
  });

  it('returns nothing for a package that implies no capability', () => {
    assert.equal(capabilityOf('left-pad'), undefined);
  });

  it('maps every validation library to the same capability, whichever the project chose', () => {
    for (const pkg of ['@vuelidate/core', 'vee-validate', 'yup', 'zod', 'joi', 'cbvalidation']) {
      assert.equal(capabilityOf(pkg)?.capability, 'form-validation', pkg);
    }
  });
});

describe('isReadablePackage', () => {
  it('claims only the specific packages the platform can actually read', () => {
    assert.equal(isReadablePackage('axios'), true);
    assert.equal(isReadablePackage('@vuelidate/core'), true);
  });

  it('does not claim a sibling package just because its capability is supported', () => {
    // The decisive case. Vuelidate schemas ARE read; yup, vee-validate and
    // zod are not. Treating readability as a property of the capability
    // would report a yup project's validation coverage as complete when the
    // platform cannot see a single one of its rules.
    for (const pkg of ['yup', 'vee-validate', 'zod', 'joi', 'cbvalidation']) {
      assert.equal(isReadablePackage(pkg), false, pkg);
    }
  });

  it('does not claim capabilities with no reader at all — the gap must stay visible', () => {
    for (const pkg of ['jwt', 'cbmongodb', 'cbq', 'cbmailservices']) {
      assert.equal(isReadablePackage(pkg), false, pkg);
    }
  });

  it('returns false for a package that implies no capability', () => {
    assert.equal(isReadablePackage('left-pad'), false);
  });
});

describe('extractDeclaredPackages', () => {
  it('reads npm dependencies across all dependency sections', () => {
    const names = extractDeclaredPackages(
      'package.json',
      JSON.stringify({
        dependencies: { axios: '^1.0.0', '@vuelidate/core': '^2.0.0' },
        devDependencies: { vitest: '^1.0.0' },
      }),
    ).map((p) => p.name);

    assert.ok(names.includes('axios'));
    assert.ok(names.includes('@vuelidate/core'));
    assert.ok(names.includes('vitest'));
  });

  it('reads CommandBox box.json, which is how a ColdBox app declares its stack', () => {
    const names = extractDeclaredPackages(
      'box.json',
      JSON.stringify({ dependencies: { coldbox: '^6.0.0', cbmongodb: '^3.5.0', jwt: '^1.1.0' } }),
    ).map((p) => p.name);

    assert.deepEqual(names.sort(), ['cbmongodb', 'coldbox', 'jwt']);
  });

  it('reads requirements.txt, ignoring comments and version specifiers', () => {
    const names = extractDeclaredPackages(
      'requirements.txt',
      ['# web', 'Django==4.2', 'requests>=2.0', '', 'pydantic'].join('\n'),
    ).map((p) => p.name);

    assert.deepEqual(names.sort(), ['Django', 'pydantic', 'requests']);
  });

  it('reads Maven and NuGet manifests', () => {
    const maven = extractDeclaredPackages(
      'pom.xml',
      '<dependency><artifactId>hibernate-validator</artifactId></dependency>',
    ).map((p) => p.name);
    assert.deepEqual(maven, ['hibernate-validator']);

    const nuget = extractDeclaredPackages('Api.csproj', '<PackageReference Include="FluentValidation" />').map(
      (p) => p.name,
    );
    assert.deepEqual(nuget, ['FluentValidation']);
  });

  it('records where a package was declared, so the capability can cite evidence', () => {
    const [pkg] = extractDeclaredPackages('box.json', '{\n  "dependencies": {\n    "cbq": "^2.0.3"\n  }\n}');
    assert.equal(pkg.name, 'cbq');
    assert.equal(pkg.line, 3);
    assert.match(pkg.snippet ?? '', /cbq/);
  });

  it('returns nothing for a malformed manifest rather than throwing', () => {
    assert.deepEqual(extractDeclaredPackages('package.json', '{ not valid json'), []);
  });

  it('end to end: a ColdBox manifest yields the capabilities that change how tests must be written', () => {
    // Taken from a real application. Each of these changes test generation:
    // tokens not cookies, documents not SQL, queued work that is not
    // immediately observable.
    const declared = extractDeclaredPackages(
      'box.json',
      JSON.stringify({
        dependencies: { coldbox: '^6.0.0', cbmongodb: '^3.5.0', jwt: '^1.1.0', cbq: '^2.0.3' },
      }),
    );

    const found = declared.map((p) => capabilityOf(p.name)?.capability).filter(Boolean);
    assert.ok(found.includes('orm'));
    assert.ok(found.includes('auth'));
    assert.ok(found.includes('async-jobs'));
  });
});
