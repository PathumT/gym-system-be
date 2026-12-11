import tseslint from 'typescript-eslint';

export default tseslint.config(
  { ignores: ['dist/**'] },
  ...tseslint.configs.recommended,
  {
    files: ['src/**/*.ts'],
    rules: { '@typescript-eslint/no-unused-vars': ['error', { ignoreRestSiblings: true }] },
  },
  {
    files: ['test/**/*.unit.cjs', 'jest.config.cjs'],
    rules: { '@typescript-eslint/no-require-imports': 'off' },
  },
);
