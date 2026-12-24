import globals from 'globals';

export default [
    {
        rules: {
            'no-undef': 'error',
            'no-unused-vars': 'error',
        },
    },
    {
        files: ['**/*.user.js'],
        languageOptions: {
            sourceType: 'script',
            globals: {
                ...globals.browser,
                // Provided by the userscript's @require dependencies.
                LightweightCharts: 'readonly',
                scanStyles: 'readonly',
                cn: 'readonly',
            },
        },
    },
    {
        files: ['tests/**/*.js'],
        languageOptions: {
            sourceType: 'commonjs',
            globals: globals.node,
        },
    },
];
