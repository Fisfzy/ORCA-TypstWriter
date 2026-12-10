// BCP-47 locale normalization and worker/dialog strings for Typwriter in Orca.
// Supported locales match Typwriter's built-in app bundle: zh-Hans, zh-Hant, en, de, pt-BR.

/**
 * Map Orca's BCP-47 locale (e.g. `zh-CN`, `zh-TW`, `en-US`, `de-DE`, `pt-PT`)
 * to Typwriter's supported UI language code.
 */
export function normalizeOrcaLocale(bcp47) {
  const raw = String(bcp47 || '').trim().toLowerCase();
  if (!raw) return 'en';
  if (raw.startsWith('zh')) {
    if (raw.includes('hant') || raw.includes('-tw') || raw.includes('-hk') || raw.includes('-mo')) {
      return 'zh-Hant';
    }
    return 'zh-Hans';
  }
  if (raw.startsWith('de')) return 'de';
  if (raw.startsWith('pt')) return 'pt-BR';
  return 'en';
}

const WORKER_COPY = {
  'zh-Hans': {
    statusReady: 'Typwriter',
    statusCompiling: 'Typwriter: 编译中…',
    statusError: 'Typwriter: 编译失败',
    statusInstalling: 'Typwriter: 安装工具链…',
    statusInstallFailed: 'Typwriter: 安装失败',
    openTooltip: '打开 Typwriter 论文工作台',
    readyTooltip: (url) => `Typwriter 已就绪：${url}`,
    compiledTooltip: (main, ms) => `已编译 ${main}（${ms}ms）`,
    openOk: (url) => `已在 Orca 标签页打开 Typwriter：${url}`,
    openFallback: (url, err) => `本地服务已就绪 ${url}（${err}）`,
    compileOk: (main, rel, ms) => `编译成功：${main} -> ${rel}（${ms}ms）`,
    compileFail: (msg) => `编译失败：${msg}`,
    noWorkspace: '当前没有激活的 Orca 工作区可绑定。',
    boundWorkspace: (path) => `Typwriter 已绑定工作区：${path}`,
    pickFolderTitle: '选择论文文件夹',
    pickFileTitle: '选择文件',
    saveFileTitle: '保存文件',
    lockedTitle: 'Typwriter 工作台已锁定',
    lockedBody: '该本地工作台需要携带会话认证令牌访问。请在 Orca 底部状态栏点击 Typwriter（或按 Ctrl+Shift+Y / 在右侧面板点击“打开工作台”）打开。'
  },
  'zh-Hant': {
    statusReady: 'Typwriter',
    statusCompiling: 'Typwriter: 編譯中…',
    statusError: 'Typwriter: 編譯失敗',
    statusInstalling: 'Typwriter: 安裝工具鏈…',
    statusInstallFailed: 'Typwriter: 安裝失敗',
    openTooltip: '開啟 Typwriter 論文工作台',
    readyTooltip: (url) => `Typwriter 已就緒：${url}`,
    compiledTooltip: (main, ms) => `已編譯 ${main}（${ms}ms）`,
    openOk: (url) => `已在 Orca 分頁開啟 Typwriter：${url}`,
    openFallback: (url, err) => `本機服務已就緒 ${url}（${err}）`,
    compileOk: (main, rel, ms) => `編譯成功：${main} -> ${rel}（${ms}ms）`,
    compileFail: (msg) => `編譯失敗：${msg}`,
    noWorkspace: '目前沒有作用中的 Orca 工作區可綁定。',
    boundWorkspace: (path) => `Typwriter 已綁定工作區：${path}`,
    pickFolderTitle: '選擇論文資料夾',
    pickFileTitle: '選擇檔案',
    saveFileTitle: '儲存檔案',
    lockedTitle: 'Typwriter 工作台已鎖定',
    lockedBody: '此本機工作台需要工作階段驗證權杖。請從 Orca 狀態列點擊 Typwriter（或按 Ctrl+Shift+Y / 側邊欄「開啟工作台」）開啟。'
  },
  de: {
    statusReady: 'Typwriter',
    statusCompiling: 'Typwriter: Kompiliere…',
    statusError: 'Typwriter: Fehler',
    statusInstalling: 'Typwriter: Installiere…',
    statusInstallFailed: 'Typwriter: Installation fehlgeschlagen',
    openTooltip: 'Typwriter-Arbeitsbereich öffnen',
    readyTooltip: (url) => `Typwriter bereit unter ${url}`,
    compiledTooltip: (main, ms) => `${main} in ${ms} ms kompiliert`,
    openOk: (url) => `Typwriter im Orca-Tab geöffnet: ${url}`,
    openFallback: (url, err) => `Server läuft unter ${url} (${err})`,
    compileOk: (main, rel, ms) => `Kompiliert: ${main} -> ${rel} (${ms} ms)`,
    compileFail: (msg) => `Kompilierung fehlgeschlagen: ${msg}`,
    noWorkspace: 'Kein aktiver Orca-Arbeitsbereich zum Verknüpfen gefunden.',
    boundWorkspace: (path) => `Typwriter mit ${path} verknüpft`,
    pickFolderTitle: 'Projektordner auswählen',
    pickFileTitle: 'Datei auswählen',
    saveFileTitle: 'Datei speichern',
    lockedTitle: 'Typwriter-Arbeitsbereich gesperrt',
    lockedBody: 'Für diese lokale Instanz ist ein Sitzungs-Token erforderlich. Öffnen Sie Typwriter über die Orca-Statusleiste oder per Ctrl+Shift+Y.'
  },
  'pt-BR': {
    statusReady: 'Typwriter',
    statusCompiling: 'Typwriter: Compilando…',
    statusError: 'Typwriter: Erro',
    statusInstalling: 'Typwriter: Instalando…',
    statusInstallFailed: 'Typwriter: Falha ao instalar',
    openTooltip: 'Abrir bancada Typwriter',
    readyTooltip: (url) => `Typwriter pronto em ${url}`,
    compiledTooltip: (main, ms) => `Compilado ${main} em ${ms}ms`,
    openOk: (url) => `Typwriter aberto na aba do Orca: ${url}`,
    openFallback: (url, err) => `Servidor ativo em ${url} (${err})`,
    compileOk: (main, rel, ms) => `Compilado ${main} -> ${rel} (${ms}ms)`,
    compileFail: (msg) => `Falha na compilação: ${msg}`,
    noWorkspace: 'Nenhum espaço de trabalho ativo do Orca para vincular.',
    boundWorkspace: (path) => `Typwriter vinculado a ${path}`,
    pickFolderTitle: 'Selecionar pasta do projeto',
    pickFileTitle: 'Selecionar arquivo',
    saveFileTitle: 'Salvar arquivo',
    lockedTitle: 'Bancada Typwriter bloqueada',
    lockedBody: 'Esta bancada local exige um token de sessão. Abra o Typwriter pela barra de status do Orca ou usando Ctrl+Shift+Y.'
  },
  en: {
    statusReady: 'Typwriter',
    statusCompiling: 'Typwriter: Compiling…',
    statusError: 'Typwriter: Error',
    statusInstalling: 'Typwriter: Installing…',
    statusInstallFailed: 'Typwriter: Install Failed',
    openTooltip: 'Open Typwriter Workbench',
    readyTooltip: (url) => `Typwriter ready at ${url}`,
    compiledTooltip: (main, ms) => `Compiled ${main} in ${ms}ms`,
    openOk: (url) => `Opened Typwriter at ${url}`,
    openFallback: (url, err) => `Typwriter server running at ${url} (${err})`,
    compileOk: (main, rel, ms) => `Compiled ${main} -> ${rel} (${ms}ms)`,
    compileFail: (msg) => `Compile failed: ${msg}`,
    noWorkspace: 'No active Orca workspace to bind.',
    boundWorkspace: (path) => `Bound Typwriter to ${path}`,
    pickFolderTitle: 'Select Paper Folder',
    pickFileTitle: 'Select File',
    saveFileTitle: 'Save File',
    lockedTitle: 'Typwriter Workbench Locked',
    lockedBody: 'This local workbench requires a session token. Open it from the Orca status bar, sidebar panel, or press Ctrl+Shift+Y.'
  }
};

export function workerStrings(bcp47) {
  const lang = normalizeOrcaLocale(bcp47);
  return WORKER_COPY[lang] || WORKER_COPY.en;
}
