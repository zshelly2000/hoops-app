import { defineConfig, globalIgnores } from 'eslint/config'
import nextVitals from 'eslint-config-next/core-web-vitals'
import nextTs from 'eslint-config-next/typescript'

export default defineConfig([
  ...nextVitals,
  ...nextTs,
  globalIgnores(['.next/**', 'node_modules/**', 'scripts/**', 'next-env.d.ts']),
  {
    rules: {
      // The fetch-on-mount pattern (setLoading/setError inside useEffect) is used
      // across every page. It is correct today; rewriting it is a refactor of
      // its own, not lint cleanup. Kept visible as a warning.
      'react-hooks/set-state-in-effect': 'warn',
    },
  },
])
