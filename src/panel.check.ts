import { defineCheck } from 'orca/testing';

const readyStatus = {
  running: true,
  port: 49210,
  workbenchUrl: 'http://127.0.0.1:49210/typwriter/#/workspace',
  activeRoot: '/papers/thesis',
  orcaWorkspacePath: '/papers/thesis',
  orcaWorkspaceName: 'thesis',
  mainFile: 'main.typ',
  typFiles: ['main.typ', 'sections/intro.typ', 'sections/method.typ'],
  compiling: false,
  lastCompile: { ok: true, main: 'main.typ', rel: 'output/main.pdf', ms: 420 },
  toolchain: {
    tinymist: { available: true, path: '/bin/tinymist', source: 'managed', version: 'tinymist 0.15.12' },
    typst: { available: true, path: '/bin/typst', version: 'typst 0.15.1' },
    l2wordBundled: true
  }
};

export default defineCheck({
  ready: {
    requests: {
      'typwriter.status': readyStatus
    }
  },
  unbound: {
    requests: {
      'typwriter.status': {
        ...readyStatus,
        running: false,
        port: 0,
        workbenchUrl: null,
        activeRoot: null,
        mainFile: null,
        typFiles: [],
        lastCompile: null,
        toolchain: {
          tinymist: { available: false, path: null, source: null, version: null },
          typst: { available: false, path: null, version: null },
          l2wordBundled: true
        }
      }
    }
  },
  compileError: {
    requests: {
      'typwriter.status': {
        ...readyStatus,
        lastCompile: {
          ok: false,
          error: 'compile-failed',
          detail: 'error: unknown variable `foo` at main.typ:12:5',
          ms: 190
        }
      }
    }
  }
});
