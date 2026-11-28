import { defineConfig } from 'vite-plus';

export default defineConfig({
  fmt: {
    ignorePatterns: ['core/**', 'runtimes/**', 'skills/**', 'templates/**', 'tests/**/*.md'],
    semi: true,
    singleQuote: true,
    jsxSingleQuote: false,
    singleAttributePerLine: true,
    printWidth: 100,
    jsdoc: {
      capitalizeDescriptions: false,
      lineWrappingStyle: 'balance',
      commentLineStrategy: 'singleLine',
      separateTagGroups: true,
    },
    sortPackageJson: {
      sortScripts: false,
    },
    sortImports: {
      customGroups: [
        {
          groupName: 'vite',
          elementNamePattern: ['vite'],
        },
        {
          groupName: 'vite-plugins',
          elementNamePattern: ['@vitejs/**', 'vite-**'],
        },
        {
          groupName: 'workspace',
          elementNamePattern: ['@agent-workbench/**'],
        },
      ],
      groups: [
        'builtin',
        'vite',
        { newlinesBetween: false },
        'vite-plugins',
        'external',
        'workspace',
        ['internal', 'subpath'],
        ['parent', 'sibling', 'index'],
        'style',
        'unknown',
      ],
    },
  },
  lint: {
    plugins: ['import', 'jsdoc', 'eslint', 'typescript', 'unicorn', 'oxc', 'promise'],
    options: { typeAware: true, typeCheck: true },
    rules: {
      curly: ['error', 'all'],
      'func-style': ['error', 'declaration'],
      'no-nested-ternary': 'warn',
      'import/no-cycle': 'error',
      'unicorn/filename-case': [
        'warn',
        {
          case: 'kebabCase',
          ignore: ['^\\[.*\\]\\..*$'],
        },
      ],
      'typescript/consistent-type-imports': [
        'error',
        {
          prefer: 'type-imports',
          fixStyle: 'inline-type-imports',
        },
      ],
      'typescript/no-explicit-any': 'error',
      'typescript/no-import-type-side-effects': 'error',
    },
    overrides: [
      {
        files: ['packages/workflow/src/**/*.ts'],
        rules: {
          'no-restricted-imports': [
            'error',
            {
              patterns: [
                {
                  group: ['../*', '../**'],
                  message: '请使用 #layer/module 子路径导入替代跨目录相对路径',
                },
                {
                  group: ['**/index.ts', '**/index'],
                  message: 'packages/workflow/src 内部禁止导入 index barrel 文件',
                },
              ],
            },
          ],
        },
      },
      {
        files: ['packages/workflow/src/domain/**/*.ts'],
        rules: {
          'no-restricted-imports': [
            'error',
            {
              paths: [
                {
                  name: 'node:fs',
                  message: 'domain/ 层保持纯领域逻辑，禁止直接导入 node:fs',
                },
                {
                  name: 'node:child_process',
                  message: 'domain/ 层保持纯领域逻辑，禁止直接导入 node:child_process',
                },
                {
                  name: 'node:sqlite',
                  message: 'domain/ 层保持纯领域逻辑，禁止直接导入 node:sqlite',
                },
              ],
              patterns: [
                {
                  group: ['../*', '../**'],
                  message: '请使用 #layer/module 子路径导入替代跨目录相对路径',
                },
                {
                  group: ['**/index.ts', '**/index'],
                  message: 'packages/workflow/src 内部禁止导入 index barrel 文件',
                },
                {
                  group: [
                    '#git/*',
                    '#store/*',
                    '#adapters/*',
                    '#services/*',
                    '#herdr/*',
                    '@agent-workbench/pi',
                  ],
                  message: 'domain/ 层禁止反向依赖外层基础设施或服务模块',
                },
              ],
            },
          ],
        },
      },
      {
        // 以下 5 个既有 domain 模块暂保留 I/O 依赖，待后续抽离到 ports/adapters；仍禁止跨目录相对路径与 barrel 导入。
        files: [
          'packages/workflow/src/domain/gates.ts',
          'packages/workflow/src/domain/implementation-evidence.ts',
          'packages/workflow/src/domain/paths.ts',
          'packages/workflow/src/domain/tool-access-policy.ts',
          'packages/workflow/src/domain/workflow-state.ts',
        ],
        rules: {
          'no-restricted-imports': [
            'error',
            {
              patterns: [
                {
                  group: ['../*', '../**'],
                  message: '请使用 #layer/module 子路径导入替代跨目录相对路径',
                },
                {
                  group: ['**/index.ts', '**/index'],
                  message: 'packages/workflow/src 内部禁止导入 index barrel 文件',
                },
              ],
            },
          ],
        },
      },
      {
        files: ['tests/**/*.ts'],
        rules: {
          'typescript/no-useless-default-assignment': 'off',
        },
      },
    ],
  },
  test: {
    include: ['tests/**/*.test.ts'],
    reporters: process.env.CI ? ['dot'] : ['default'],
    pool: 'forks',
    fileParallelism: true,
    testTimeout: 30_000,
    hookTimeout: 30_000,
  },
  staged: {
    '*': 'vp check --fix',
  },
});
