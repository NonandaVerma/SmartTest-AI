import type { TechnologyKind } from '../core/types';

/**
 * Technology signatures.
 *
 * Detection never relies on a single signal. Each signature contributes
 * evidence, and Module 02 combines evidence from dependency manifests, file
 * extensions, import statements and framework conventions into one finding with
 * a confidence value. A framework named in package.json but never imported
 * anywhere should not be reported with the same confidence as one that is both
 * declared and used.
 */

export interface PackageSignature {
  /** Dependency name as it appears in the manifest. */
  dependency: string | RegExp;
  name: string;
  kind: TechnologyKind;
  rendersUi?: boolean;
  /** Imports that confirm the dependency is actually used. */
  importHints?: string[];
}

/** npm / package.json */
export const NPM_SIGNATURES: PackageSignature[] = [
  { dependency: 'react', name: 'React', kind: 'ui-framework', rendersUi: true, importHints: ['react'] },
  { dependency: 'react-dom', name: 'React DOM', kind: 'library', rendersUi: true },
  { dependency: 'next', name: 'Next.js', kind: 'framework', rendersUi: true, importHints: ['next/'] },
  { dependency: 'vue', name: 'Vue', kind: 'ui-framework', rendersUi: true, importHints: ['vue'] },
  { dependency: 'nuxt', name: 'Nuxt', kind: 'framework', rendersUi: true },
  { dependency: '@angular/core', name: 'Angular', kind: 'ui-framework', rendersUi: true, importHints: ['@angular/'] },
  { dependency: 'svelte', name: 'Svelte', kind: 'ui-framework', rendersUi: true },
  { dependency: '@sveltejs/kit', name: 'SvelteKit', kind: 'framework', rendersUi: true },
  { dependency: 'solid-js', name: 'SolidJS', kind: 'ui-framework', rendersUi: true },
  { dependency: 'preact', name: 'Preact', kind: 'ui-framework', rendersUi: true },
  { dependency: 'ember-source', name: 'Ember', kind: 'ui-framework', rendersUi: true },
  { dependency: 'backbone', name: 'Backbone', kind: 'ui-framework', rendersUi: true },
  { dependency: 'jquery', name: 'jQuery', kind: 'library', rendersUi: true, importHints: ['jquery'] },

  { dependency: 'express', name: 'Express', kind: 'framework', importHints: ['express'] },
  { dependency: 'koa', name: 'Koa', kind: 'framework' },
  { dependency: 'fastify', name: 'Fastify', kind: 'framework' },
  { dependency: '@nestjs/core', name: 'NestJS', kind: 'framework', importHints: ['@nestjs/'] },
  { dependency: 'hapi', name: 'hapi', kind: 'framework' },
  { dependency: '@hapi/hapi', name: 'hapi', kind: 'framework' },

  { dependency: 'axios', name: 'Axios', kind: 'library', importHints: ['axios'] },
  { dependency: 'redux', name: 'Redux', kind: 'library' },
  { dependency: '@reduxjs/toolkit', name: 'Redux Toolkit', kind: 'library' },
  { dependency: 'zustand', name: 'Zustand', kind: 'library' },
  { dependency: '@tanstack/react-query', name: 'TanStack Query', kind: 'library' },
  { dependency: 'react-router-dom', name: 'React Router', kind: 'library', importHints: ['react-router'] },
  { dependency: 'vue-router', name: 'Vue Router', kind: 'library' },
  { dependency: 'formik', name: 'Formik', kind: 'library' },
  { dependency: 'react-hook-form', name: 'React Hook Form', kind: 'library' },
  { dependency: 'yup', name: 'Yup', kind: 'library' },
  { dependency: 'zod', name: 'Zod', kind: 'library' },
  { dependency: 'joi', name: 'Joi', kind: 'library' },
  { dependency: 'class-validator', name: 'class-validator', kind: 'library' },

  { dependency: 'sequelize', name: 'Sequelize', kind: 'orm' },
  { dependency: 'typeorm', name: 'TypeORM', kind: 'orm' },
  { dependency: 'prisma', name: 'Prisma', kind: 'orm' },
  { dependency: '@prisma/client', name: 'Prisma', kind: 'orm' },
  { dependency: 'mongoose', name: 'Mongoose', kind: 'orm' },
  { dependency: 'knex', name: 'Knex', kind: 'orm' },

  { dependency: 'pg', name: 'PostgreSQL', kind: 'database' },
  { dependency: 'mysql', name: 'MySQL', kind: 'database' },
  { dependency: 'mysql2', name: 'MySQL', kind: 'database' },
  { dependency: 'mssql', name: 'SQL Server', kind: 'database' },
  { dependency: 'mongodb', name: 'MongoDB', kind: 'database' },
  { dependency: 'redis', name: 'Redis', kind: 'database' },
  { dependency: 'ioredis', name: 'Redis', kind: 'database' },
  { dependency: 'oracledb', name: 'Oracle Database', kind: 'database' },

  { dependency: 'typescript', name: 'TypeScript', kind: 'language' },
  { dependency: 'vite', name: 'Vite', kind: 'build-tool' },
  { dependency: 'webpack', name: 'Webpack', kind: 'build-tool' },
  { dependency: 'rollup', name: 'Rollup', kind: 'build-tool' },
  { dependency: 'parcel', name: 'Parcel', kind: 'build-tool' },
  { dependency: 'esbuild', name: 'esbuild', kind: 'build-tool' },

  { dependency: '@playwright/test', name: 'Playwright', kind: 'test-tool' },
  { dependency: 'playwright', name: 'Playwright', kind: 'test-tool' },
  { dependency: 'cypress', name: 'Cypress', kind: 'test-tool' },
  { dependency: 'jest', name: 'Jest', kind: 'test-tool' },
  { dependency: 'vitest', name: 'Vitest', kind: 'test-tool' },
  { dependency: 'mocha', name: 'Mocha', kind: 'test-tool' },
  { dependency: 'selenium-webdriver', name: 'Selenium', kind: 'test-tool' },

  { dependency: 'passport', name: 'Passport', kind: 'library' },
  { dependency: 'jsonwebtoken', name: 'JSON Web Token', kind: 'library' },
  { dependency: 'bcrypt', name: 'bcrypt', kind: 'library' },
  { dependency: 'bcryptjs', name: 'bcrypt', kind: 'library' },
];

/** Python: requirements.txt / pyproject.toml / Pipfile */
export const PYTHON_SIGNATURES: PackageSignature[] = [
  { dependency: 'django', name: 'Django', kind: 'framework', rendersUi: true, importHints: ['django'] },
  { dependency: 'djangorestframework', name: 'Django REST Framework', kind: 'framework' },
  { dependency: 'flask', name: 'Flask', kind: 'framework', rendersUi: true, importHints: ['flask'] },
  { dependency: 'fastapi', name: 'FastAPI', kind: 'framework', importHints: ['fastapi'] },
  { dependency: 'starlette', name: 'Starlette', kind: 'framework' },
  { dependency: 'tornado', name: 'Tornado', kind: 'framework' },
  { dependency: 'pyramid', name: 'Pyramid', kind: 'framework' },
  { dependency: 'bottle', name: 'Bottle', kind: 'framework' },
  { dependency: 'sqlalchemy', name: 'SQLAlchemy', kind: 'orm', importHints: ['sqlalchemy'] },
  { dependency: 'alembic', name: 'Alembic', kind: 'library' },
  { dependency: 'pydantic', name: 'Pydantic', kind: 'library', importHints: ['pydantic'] },
  { dependency: 'marshmallow', name: 'Marshmallow', kind: 'library' },
  { dependency: 'celery', name: 'Celery', kind: 'library' },
  { dependency: 'requests', name: 'Requests', kind: 'library', importHints: ['requests'] },
  { dependency: 'httpx', name: 'HTTPX', kind: 'library' },
  { dependency: 'psycopg2', name: 'PostgreSQL', kind: 'database' },
  { dependency: 'psycopg2-binary', name: 'PostgreSQL', kind: 'database' },
  { dependency: 'pymysql', name: 'MySQL', kind: 'database' },
  { dependency: 'pymongo', name: 'MongoDB', kind: 'database' },
  { dependency: 'pyodbc', name: 'ODBC Database', kind: 'database' },
  { dependency: 'pytest', name: 'pytest', kind: 'test-tool' },
  { dependency: 'jinja2', name: 'Jinja2', kind: 'library', rendersUi: true },
];

/** Java/Maven: pom.xml artifactIds */
export const JAVA_SIGNATURES: PackageSignature[] = [
  { dependency: /spring-boot/, name: 'Spring Boot', kind: 'framework' },
  { dependency: /spring-webmvc|spring-web/, name: 'Spring MVC', kind: 'framework', rendersUi: true },
  { dependency: /spring-security/, name: 'Spring Security', kind: 'library' },
  { dependency: /spring-data-jpa/, name: 'Spring Data JPA', kind: 'orm' },
  { dependency: /hibernate/, name: 'Hibernate', kind: 'orm' },
  { dependency: /struts/, name: 'Struts', kind: 'framework', rendersUi: true },
  { dependency: /jersey/, name: 'Jersey', kind: 'framework' },
  { dependency: /thymeleaf/, name: 'Thymeleaf', kind: 'library', rendersUi: true },
  { dependency: /junit/, name: 'JUnit', kind: 'test-tool' },
  { dependency: /mysql-connector/, name: 'MySQL', kind: 'database' },
  { dependency: /postgresql/, name: 'PostgreSQL', kind: 'database' },
];

/** .NET: PackageReference includes */
export const DOTNET_SIGNATURES: PackageSignature[] = [
  { dependency: /^Microsoft\.AspNetCore(\.|$)/, name: 'ASP.NET Core', kind: 'framework', rendersUi: true },
  { dependency: /^Microsoft\.AspNet\.Mvc/, name: 'ASP.NET MVC', kind: 'framework', rendersUi: true },
  { dependency: /^Microsoft\.EntityFrameworkCore/, name: 'Entity Framework Core', kind: 'orm' },
  { dependency: /^EntityFramework$/, name: 'Entity Framework', kind: 'orm' },
  { dependency: /^Dapper$/, name: 'Dapper', kind: 'orm' },
  { dependency: /^Microsoft\.AspNetCore\.Identity/, name: 'ASP.NET Identity', kind: 'library' },
  { dependency: /^Newtonsoft\.Json$/, name: 'Newtonsoft.Json', kind: 'library' },
  { dependency: /^FluentValidation/, name: 'FluentValidation', kind: 'library' },
  { dependency: /^Serilog/, name: 'Serilog', kind: 'library' },
  { dependency: /^xunit/, name: 'xUnit', kind: 'test-tool' },
  { dependency: /^NUnit$/, name: 'NUnit', kind: 'test-tool' },
  { dependency: /^Npgsql/, name: 'PostgreSQL', kind: 'database' },
  { dependency: /^System\.Data\.SqlClient|Microsoft\.Data\.SqlClient/, name: 'SQL Server', kind: 'database' },
];

/** PHP: composer.json */
export const PHP_SIGNATURES: PackageSignature[] = [
  { dependency: /^laravel\/framework$/, name: 'Laravel', kind: 'framework', rendersUi: true },
  { dependency: /^symfony\//, name: 'Symfony', kind: 'framework', rendersUi: true },
  { dependency: /^codeigniter4?\//, name: 'CodeIgniter', kind: 'framework', rendersUi: true },
  { dependency: /^yiisoft\//, name: 'Yii', kind: 'framework', rendersUi: true },
  { dependency: /^cakephp\//, name: 'CakePHP', kind: 'framework', rendersUi: true },
  { dependency: /^doctrine\/orm$/, name: 'Doctrine ORM', kind: 'orm' },
  { dependency: /^twig\/twig$/, name: 'Twig', kind: 'library', rendersUi: true },
  { dependency: /^phpunit\/phpunit$/, name: 'PHPUnit', kind: 'test-tool' },
];

/**
 * ColdFusion detection is signature-light because CFML projects frequently
 * declare nothing at all. Conventions carry most of the weight here.
 */
export interface ConventionSignature {
  name: string;
  kind: TechnologyKind;
  rendersUi?: boolean;
  /** Filenames (lowercased) that indicate this technology. */
  filenames?: string[];
  /** Path patterns that indicate this technology. */
  pathPatterns?: RegExp[];
  /** Content patterns checked inside matching files. */
  contentPatterns?: Array<{ pattern: RegExp; inExtensions: string[] }>;
  /** Extensions whose mere presence is evidence. */
  extensions?: string[];
}

export const CONVENTION_SIGNATURES: ConventionSignature[] = [
  {
    name: 'ColdFusion',
    kind: 'language',
    rendersUi: true,
    extensions: ['.cfc', '.cfm', '.cfml'],
    filenames: ['application.cfc', 'application.cfm'],
  },
  {
    name: 'ColdBox',
    kind: 'framework',
    rendersUi: true,
    filenames: ['coldbox.cfc', 'box.json'],
    pathPatterns: [/(?:^|\/)handlers\//i, /(?:^|\/)modules_app\//i, /(?:^|\/)config\/ColdBox\.cfc$/i],
    contentPatterns: [{ pattern: /\bextends\s*=\s*["']coldbox\./i, inExtensions: ['.cfc'] }],
  },
  {
    name: 'FW/1',
    kind: 'framework',
    rendersUi: true,
    contentPatterns: [{ pattern: /\bextends\s*=\s*["']framework\.one["']/i, inExtensions: ['.cfc'] }],
  },
  {
    name: 'Lucee',
    kind: 'runtime',
    filenames: ['.cfconfig.json', 'lucee-web.xml.cfm'],
    pathPatterns: [/(?:^|\/)WEB-INF\/lucee\//i],
  },
  {
    name: 'Adobe ColdFusion',
    kind: 'runtime',
    pathPatterns: [/(?:^|\/)WEB-INF\/cfusion\//i],
  },
  {
    name: 'Django',
    kind: 'framework',
    rendersUi: true,
    filenames: ['manage.py'],
    pathPatterns: [/(?:^|\/)urls\.py$/, /(?:^|\/)wsgi\.py$/, /(?:^|\/)asgi\.py$/],
    contentPatterns: [{ pattern: /\bfrom\s+django\b/, inExtensions: ['.py'] }],
  },
  {
    name: 'ASP.NET Core',
    kind: 'framework',
    rendersUi: true,
    filenames: ['startup.cs', 'program.cs', 'appsettings.json'],
    contentPatterns: [{ pattern: /\busing\s+Microsoft\.AspNetCore\b/, inExtensions: ['.cs'] }],
  },
  {
    name: 'Blazor',
    kind: 'ui-framework',
    rendersUi: true,
    extensions: ['.razor'],
  },
  {
    name: 'Java Servlet',
    kind: 'framework',
    filenames: ['web.xml'],
    contentPatterns: [{ pattern: /\bjavax\.servlet|jakarta\.servlet\b/, inExtensions: ['.java'] }],
  },
  {
    name: 'Docker',
    kind: 'container',
    filenames: ['dockerfile', 'docker-compose.yml', 'docker-compose.yaml'],
  },
  {
    name: 'Kubernetes',
    kind: 'container',
    pathPatterns: [/(?:^|\/)k8s\//i, /(?:^|\/)kubernetes\//i, /(?:^|\/)helm\//i],
  },
];

/** Import-statement patterns per language, used to confirm declared dependencies. */
export const IMPORT_PATTERNS: Record<string, RegExp[]> = {
  JavaScript: [
    /\bimport\s+(?:[\w*{},\s]+\s+from\s+)?["']([^"']+)["']/g,
    /\brequire\s*\(\s*["']([^"']+)["']\s*\)/g,
    /\bimport\s*\(\s*["']([^"']+)["']\s*\)/g,
  ],
  TypeScript: [
    /\bimport\s+(?:type\s+)?(?:[\w*{},\s]+\s+from\s+)?["']([^"']+)["']/g,
    /\brequire\s*\(\s*["']([^"']+)["']\s*\)/g,
    /\bimport\s*\(\s*["']([^"']+)["']\s*\)/g,
  ],
  Python: [/^\s*from\s+([\w.]+)\s+import\b/gm, /^\s*import\s+([\w.]+)/gm],
  'C#': [/^\s*using\s+([\w.]+)\s*;/gm],
  Java: [/^\s*import\s+(?:static\s+)?([\w.]+)\s*;/gm],
  PHP: [/^\s*use\s+([\w\\]+)\s*;/gm, /\brequire(?:_once)?\s*\(?["']([^"']+)["']/g],
  ColdFusion: [
    /\bcreateObject\s*\(\s*["']component["']\s*,\s*["']([^"']+)["']/gi,
    /\bnew\s+([\w.]+)\s*\(/g,
    /<cfinclude\s+template\s*=\s*["']([^"']+)["']/gi,
    /\bextends\s*=\s*["']([^"']+)["']/gi,
  ],
};

/** Normalise a dependency version range into something readable. */
export function normalizeVersion(raw: string | undefined): { version?: string; range?: string } {
  if (!raw || typeof raw !== 'string') return {};

  const cleaned = raw.trim();
  // Workspace/file/git protocols carry no meaningful version.
  if (/^(?:workspace:|file:|link:|git\+|github:|npm:)/i.test(cleaned)) return { range: cleaned };

  const match = cleaned.match(/(\d+)(?:\.(\d+))?(?:\.(\d+))?/);
  if (!match) return { range: cleaned };

  const major = match[1];
  return { version: match[0], range: `${major}.x` };
}
