// typwriter-orca 浏览器 shim：等价于 Texpile 的 electron/src/preload.ts。
// 在 Texpile 应用模块之前加载，把 window.texpileNative / texpileTerminal 等全局补齐，
// 全部调用转发到宿主 /typwriter/api/rpc，单向下发走 /typwriter/api/events 的 SSE，
// Orca 原生会话（window.texpileSession）走 /typwriter/api/orca-session 的 HTTP + SSE。
(function () {
  'use strict';
  if (window.__TYPWRITER_SHIM__) return;
  window.__TYPWRITER_SHIM__ = true;

  // Strip ?token= from the address bar immediately so session tokens never linger in history or screenshots.
  try {
    var parsedUrl = new URL(window.location.href);
    if (parsedUrl.searchParams.has('token')) {
      parsedUrl.searchParams.delete('token');
      var cleanSearch = parsedUrl.searchParams.toString();
      var cleanHref = parsedUrl.pathname + (cleanSearch ? '?' + cleanSearch : '') + parsedUrl.hash;
      if (window.history && typeof window.history.replaceState === 'function') {
        window.history.replaceState(window.history.state, '', cleanHref);
      }
    }
  } catch (e) {
    /* ignore */
  }

  var RPC = '/typwriter/api/rpc';

  function shimLocale() {
    var settings = window.__TEXPILE_BOOTSTRAP__ && window.__TEXPILE_BOOTSTRAP__.settings;
    var raw = String(
      (settings && settings.uiLocaleOverride === true && settings.uiLocale) ||
      window.__TYPWRITER_LOCALE__ ||
        (document && document.documentElement && document.documentElement.lang) ||
        'en'
    )
      .trim()
      .toLowerCase();
    if (raw.indexOf('zh') === 0) {
      if (raw.indexOf('hant') >= 0 || raw.indexOf('-tw') >= 0 || raw.indexOf('-hk') >= 0 || raw.indexOf('-mo') >= 0) {
        return 'zh-Hant';
      }
      return 'zh-Hans';
    }
    if (raw.indexOf('de') === 0) return 'de';
    if (raw.indexOf('pt') === 0) return 'pt-BR';
    return 'en';
  }

  var SHIM_COPY = {
    'zh-Hans': {
      hostNeedsRestart: '这个功能需要更新后的宿主代码：请重启 Orca，或在「插件」页把 Typwriter 关掉再打开。',
      sessionExpired: '写作台与宿主的连接已失效（宿主可能刚重启过）。请在 Orca 侧栏重新打开写作台。',
      browseNonJson: '宿主返回了非 JSON 响应（HTTP {status}）',
      requestFailed: '请求失败',
      requestTimeout: '请求超时（20s）',
      chooseFile: '选择文件',
      chooseFolder: '选择文件夹',
      choosePaperFolder: '选择论文文件夹',
      chooseExportDir: '选择导出目录',
      saveTitle: '保存',
      cancel: '取消',
      upOneLevel: '↑ 上一级',
      pathPlaceholder: '输入绝对路径，回车跳转',
      goBtn: '转到',
      newFolderBtn: '＋ 新建文件夹',
      newFolderPlaceholder: '新文件夹名称',
      createBtn: '创建',
      selectThisFile: '选择此文件',
      selectThisFolder: '选择此文件夹',
      emptyUnreadableDir: '（无法列出这个目录）',
      emptyNoDrives: '（没有可用的驱动器）',
      emptyNoMatchFiles: '（这个目录下没有文件夹或匹配的文件）',
      emptyNoSubfolders: '（这个目录下没有子文件夹）',
      loading: '载入中…',
      truncated: '目录项过多，列表已截断',
      cannotReadDir: '无法读取该目录',
      alreadyTopLevel: '已经在顶层目录',
      enterFolderName: '请输入文件夹名称',
      cannotCreateFolder: '无法创建文件夹',
      savedToast: '已保存：{path}',
      synctexUnavailable: 'Typst 没有 SyncTeX 数据；请用右侧「预览」面板点击跳转（tinymist 提供）。',
      channelUnavailable: '通道不可用',
      sessionNonJson: 'Orca 会话接口 {ep} 返回了非 JSON 响应（HTTP {status}）',
      sessionError: 'Orca 会话接口出错: {ep}',
      sessionTimeout: 'Orca 会话接口超时（{sec}s）: {ep}',
      sessionFollowConnectFail: '无法连接 Orca 会话流: {msg}',
      sessionFollowClosed: 'Orca 会话流不可用（会话可能已结束）',
      sessionFollowDisconnected: 'Orca 会话流断开',
      hostStaleBanner: '写作台的宿主代码已更新，但 Orca 还在运行旧版本，新功能暂时不可用。请在 Orca 的「插件」页把 Typwriter 关掉再打开，或重启 Orca。',
      hostStaleDismiss: '知道了',
      switchedAgentNewChat: '已切换到 {agent}，并开启新对话',
      keptLiveSessionModel: '当前对话继续使用 {current}；新对话将使用 {next}。',
      agentDefaultModel: '默认模型',
      turnDiffSummary: 'AI 本轮修改了 {files} 个文件 (+{added} / -{removed})',
      viewDiff: '查看 Diff',
      revertTurn: '撤销本轮',
      revertedToast: '已撤销本轮 AI 修改（{files} 个文件）',
      revertFailed: '撤销失败：{err}',
      diffModalTitle: '本轮 AI 文件修改对比',
      agentQuickSwitchLabel: 'Orca 代理',
      openInOrcaBtn: '查看 Orca 会话 ID',
      copiedOrcaId: '已复制 Orca 会话 ID：{id}',
      noOrcaSessionYet: '当前对话尚未发送消息，发送首条消息后会在 Orca 中创建会话。',
      closeBtn: '关闭',
      orcaDiffBtn: 'Orca 对比',
      orcaDiffTitle: '在 Orca 原生 Diff 标签页中打开所有改动的文件',
      orcaDiffFileTitle: '在 Orca 原生 Diff 标签页中查看这个文件的改动',
      orcaDiffFailed: '无法在 Orca 中打开 Diff：{err}'
    },
    'zh-Hant': {
      hostNeedsRestart: '此功能需要更新後的宿主程式碼：請重啟 Orca，或在「外掛」頁將 Typwriter 關閉後再開啟。',
      sessionExpired: '寫作台與宿主的連線已失效（宿主可能剛重啟）。請在 Orca 側欄重新開啟寫作台。',
      browseNonJson: '宿主回傳了非 JSON 回應（HTTP {status}）',
      requestFailed: '請求失敗',
      requestTimeout: '請求逾時（20s）',
      chooseFile: '選擇檔案',
      chooseFolder: '選擇資料夾',
      choosePaperFolder: '選擇論文資料夾',
      chooseExportDir: '選擇匯出目錄',
      saveTitle: '儲存',
      cancel: '取消',
      upOneLevel: '↑ 上一層',
      pathPlaceholder: '輸入絕對路徑，按 Enter 前往',
      goBtn: '前往',
      newFolderBtn: '＋ 新增資料夾',
      newFolderPlaceholder: '新資料夾名稱',
      createBtn: '建立',
      selectThisFile: '選擇此檔案',
      selectThisFolder: '選擇此資料夾',
      emptyUnreadableDir: '（無法列出此目錄）',
      emptyNoDrives: '（沒有可用的磁碟機）',
      emptyNoMatchFiles: '（此目錄下沒有資料夾或相符的檔案）',
      emptyNoSubfolders: '（此目錄下沒有子資料夾）',
      loading: '載入中…',
      truncated: '目錄項目過多，清單已截斷',
      cannotReadDir: '無法讀取該目錄',
      alreadyTopLevel: '已在最上層目錄',
      enterFolderName: '請輸入資料夾名稱',
      cannotCreateFolder: '無法建立資料夾',
      savedToast: '已儲存：{path}',
      synctexUnavailable: 'Typst 沒有 SyncTeX 資料；請使用右側「預覽」面板點擊跳轉（tinymist 提供）。',
      channelUnavailable: '通道無法使用',
      sessionNonJson: 'Orca 工作階段介面 {ep} 回傳了非 JSON 回應（HTTP {status}）',
      sessionError: 'Orca 工作階段介面錯誤: {ep}',
      sessionTimeout: 'Orca 工作階段介面逾時（{sec}s）: {ep}',
      sessionFollowConnectFail: '無法連線 Orca 工作階段串流: {msg}',
      sessionFollowClosed: 'Orca 工作階段串流無法使用（工作階段可能已結束）',
      sessionFollowDisconnected: 'Orca 工作階段串流中斷',
      hostStaleBanner: '寫作台的宿主程式碼已更新，但 Orca 仍在執行舊版本。請在 Orca 外掛頁面停用並重新啟用 Typwriter，或重啟 Orca。',
      hostStaleDismiss: '知道了',
      switchedAgentNewChat: '已切換到 {agent}，並開啟新對話',
      keptLiveSessionModel: '目前對話繼續使用 {current}；新對話將使用 {next}。',
      agentDefaultModel: '預設模型',
      turnDiffSummary: 'AI 本輪修改了 {files} 個檔案 (+{added} / -{removed})',
      viewDiff: '查看 Diff',
      revertTurn: '復原本輪',
      revertedToast: '已復原本輪 AI 修改（{files} 個檔案）',
      revertFailed: '復原失敗：{err}',
      diffModalTitle: '本輪 AI 檔案修改對比',
      agentQuickSwitchLabel: 'Orca 代理',
      openInOrcaBtn: '查看 Orca 工作階段 ID',
      copiedOrcaId: '已複製 Orca 工作階段 ID：{id}',
      noOrcaSessionYet: '目前對話尚未傳送訊息，傳送第一則訊息後會在 Orca 中建立工作階段。',
      closeBtn: '關閉',
      orcaDiffBtn: 'Orca 對比',
      orcaDiffTitle: '在 Orca 原生 Diff 分頁中開啟所有變更的檔案',
      orcaDiffFileTitle: '在 Orca 原生 Diff 分頁中查看這個檔案的變更',
      orcaDiffFailed: '無法在 Orca 中開啟 Diff：{err}'
    },
    de: {
      hostNeedsRestart: 'Diese Funktion erfordert neu geladenen Host-Code: Bitte starten Sie Orca neu oder laden Sie Typwriter unter Plugins neu.',
      sessionExpired: 'Die Verbindung zum Typwriter-Host ist abgelaufen (Host wurde neu gestartet). Bitte öffnen Sie Typwriter erneut über die Orca-Seitenleiste.',
      browseNonJson: 'Nicht-JSON-Antwort vom Host (HTTP {status})',
      requestFailed: 'Anfrage fehlgeschlagen',
      requestTimeout: 'Zeitüberschreitung (20s)',
      chooseFile: 'Datei auswählen',
      chooseFolder: 'Ordner auswählen',
      choosePaperFolder: 'Projektordner auswählen',
      chooseExportDir: 'Exportordner auswählen',
      saveTitle: 'Speichern',
      cancel: 'Abbrechen',
      upOneLevel: '↑ Nach oben',
      pathPlaceholder: 'Absoluten Pfad eingeben + Enter',
      goBtn: 'Öffnen',
      newFolderBtn: '＋ Neuer Ordner',
      newFolderPlaceholder: 'Ordnername',
      createBtn: 'Erstellen',
      selectThisFile: 'Diese Datei wählen',
      selectThisFolder: 'Diesen Ordner wählen',
      emptyUnreadableDir: '(Verzeichnis kann nicht gelesen werden)',
      emptyNoDrives: '(Keine Laufwerke verfügbar)',
      emptyNoMatchFiles: '(Keine Unterordner oder passenden Dateien)',
      emptyNoSubfolders: '(Keine Unterordner)',
      loading: 'Laden…',
      truncated: 'Zu viele Einträge; Liste gekürzt',
      cannotReadDir: 'Verzeichnis konnte nicht gelesen werden',
      alreadyTopLevel: 'Bereits auf oberster Ebene',
      enterFolderName: 'Bitte einen Ordnernamen eingeben',
      cannotCreateFolder: 'Ordner konnte nicht erstellt werden',
      savedToast: 'Gespeichert: {path}',
      synctexUnavailable: 'Typst verwendet kein SyncTeX; klicken Sie direkt in der Tinymist-Vorschau rechts.',
      channelUnavailable: 'Kanal nicht verfügbar',
      sessionNonJson: 'Orca-Sitzungsendpunkt {ep} lieferte kein JSON (HTTP {status})',
      sessionError: 'Orca-Sitzungsfehler: {ep}',
      sessionTimeout: 'Zeitüberschreitung bei Orca-Sitzung ({sec}s): {ep}',
      sessionFollowConnectFail: 'Verbindung zum Orca-Sitzungsstream fehlgeschlagen: {msg}',
      sessionFollowClosed: 'Orca-Sitzungsstream nicht verfügbar (Sitzung evtl. beendet)',
      sessionFollowDisconnected: 'Orca-Sitzungsstream getrennt',
      hostStaleBanner: 'Der Typwriter-Host wurde aktualisiert, aber Orca führt noch eine ältere Version aus. Bitte Typwriter neu starten.',
      hostStaleDismiss: 'OK',
      switchedAgentNewChat: 'Zu {agent} gewechselt und ein neuer Chat gestartet',
      keptLiveSessionModel: 'Dieser Chat nutzt weiterhin {current}; neue Chats verwenden {next}.',
      agentDefaultModel: 'das Standardmodell',
      turnDiffSummary: 'Die KI hat in dieser Runde {files} Datei(en) geändert (+{added} / -{removed})',
      viewDiff: 'Diff anzeigen',
      revertTurn: 'Runde rückgängig',
      revertedToast: 'KI-Änderungen der Runde rückgängig gemacht ({files} Datei(en))',
      revertFailed: 'Rückgängig machen fehlgeschlagen: {err}',
      diffModalTitle: 'Datei-Änderungen der KI-Runde',
      agentQuickSwitchLabel: 'Orca-Agent',
      openInOrcaBtn: 'Orca-Sitzungs-ID anzeigen',
      copiedOrcaId: 'Orca-Sitzungs-ID kopiert: {id}',
      noOrcaSessionYet: 'Noch keine Orca-Sitzung – nach der ersten Nachricht wird eine erstellt.',
      closeBtn: 'Schließen',
      orcaDiffBtn: 'Orca-Diff',
      orcaDiffTitle: 'Alle geänderten Dateien im nativen Diff-Tab von Orca öffnen',
      orcaDiffFileTitle: 'Änderungen dieser Datei im nativen Diff-Tab von Orca anzeigen',
      orcaDiffFailed: 'Diff konnte in Orca nicht geöffnet werden: {err}'
    },
    'pt-BR': {
      hostNeedsRestart: 'Este recurso requer código de host atualizado: reinicie o Orca ou recarregue o Typwriter na aba Plugins.',
      sessionExpired: 'A conexão com o host do Typwriter expirou (o host pode ter sido reiniciado). Reabra pela barra lateral do Orca.',
      browseNonJson: 'Resposta não JSON do host (HTTP {status})',
      requestFailed: 'Falha na solicitação',
      requestTimeout: 'Tempo limite excedido (20s)',
      chooseFile: 'Selecionar arquivo',
      chooseFolder: 'Selecionar pasta',
      choosePaperFolder: 'Selecionar pasta do projeto',
      chooseExportDir: 'Selecionar pasta de exportação',
      saveTitle: 'Salvar',
      cancel: 'Cancelar',
      upOneLevel: '↑ Acima',
      pathPlaceholder: 'Digite o caminho absoluto e Enter',
      goBtn: 'Ir',
      newFolderBtn: '＋ Nova pasta',
      newFolderPlaceholder: 'Nome da nova pasta',
      createBtn: 'Criar',
      selectThisFile: 'Selecionar este arquivo',
      selectThisFolder: 'Selecionar esta pasta',
      emptyUnreadableDir: '(Não foi possível listar este diretório)',
      emptyNoDrives: '(Nenhuma unidade disponível)',
      emptyNoMatchFiles: '(Nenhuma subpasta ou arquivo compatível)',
      emptyNoSubfolders: '(Nenhuma subpasta)',
      loading: 'Carregando…',
      truncated: 'Muitos itens; lista truncada',
      cannotReadDir: 'Não foi possível ler o diretório',
      alreadyTopLevel: 'Já está no nível raiz',
      enterFolderName: 'Digite o nome da pasta',
      cannotCreateFolder: 'Não foi possível criar a pasta',
      savedToast: 'Salvo: {path}',
      synctexUnavailable: 'Typst não usa SyncTeX; clique na prévia do tinymist à direita para ir ao código.',
      channelUnavailable: 'Canal indisponível',
      sessionNonJson: 'Endpoint de sessão Orca {ep} retornou resposta não JSON (HTTP {status})',
      sessionError: 'Erro na interface de sessão Orca: {ep}',
      sessionTimeout: 'Tempo limite na sessão Orca ({sec}s): {ep}',
      sessionFollowConnectFail: 'Falha ao conectar ao stream da sessão Orca: {msg}',
      sessionFollowClosed: 'Stream da sessão Orca indisponível (a sessão pode ter terminado)',
      sessionFollowDisconnected: 'Stream da sessão Orca desconectado',
      hostStaleBanner: 'O código do host do Typwriter foi atualizado, mas o Orca ainda executa uma versão antiga. Reinicie o plugin ou o Orca.',
      hostStaleDismiss: 'Entendi',
      switchedAgentNewChat: 'Trocado para {agent} e novo chat iniciado',
      keptLiveSessionModel: 'Este chat continua usando {current}; novos chats usarão {next}.',
      agentDefaultModel: 'o modelo padrão',
      turnDiffSummary: 'A IA alterou {files} arquivo(s) nesta rodada (+{added} / -{removed})',
      viewDiff: 'Ver Diff',
      revertTurn: 'Reverter rodada',
      revertedToast: 'Edições da IA revertidas ({files} arquivo(s))',
      revertFailed: 'Falha ao reverter: {err}',
      diffModalTitle: 'Alterações de arquivos da IA nesta rodada',
      agentQuickSwitchLabel: 'Agente do Orca',
      openInOrcaBtn: 'Ver ID da sessão do Orca',
      copiedOrcaId: 'ID da sessão do Orca copiado: {id}',
      noOrcaSessionYet: 'Ainda não há sessão do Orca — envie a primeira mensagem para criá-la.',
      closeBtn: 'Fechar',
      orcaDiffBtn: 'Diff no Orca',
      orcaDiffTitle: 'Abrir todos os arquivos alterados na aba de diff nativa do Orca',
      orcaDiffFileTitle: 'Ver as alterações deste arquivo na aba de diff nativa do Orca',
      orcaDiffFailed: 'Não foi possível abrir o diff no Orca: {err}'
    },
    en: {
      hostNeedsRestart: 'This feature requires updated host code: restart Orca or reload Typwriter in Plugins.',
      sessionExpired: 'Typwriter host session expired (the host may have restarted). Reopen Typwriter from the Orca sidebar.',
      browseNonJson: 'Non-JSON response from host (HTTP {status})',
      requestFailed: 'Request failed',
      requestTimeout: 'Request timed out (20s)',
      chooseFile: 'Choose File',
      chooseFolder: 'Choose Folder',
      choosePaperFolder: 'Choose Paper Folder',
      chooseExportDir: 'Choose Export Folder',
      saveTitle: 'Save',
      cancel: 'Cancel',
      upOneLevel: '↑ Up',
      pathPlaceholder: 'Enter absolute path and press Enter',
      goBtn: 'Go',
      newFolderBtn: '＋ New Folder',
      newFolderPlaceholder: 'New folder name',
      createBtn: 'Create',
      selectThisFile: 'Select This File',
      selectThisFolder: 'Select This Folder',
      emptyUnreadableDir: '(Cannot list this directory)',
      emptyNoDrives: '(No drives available)',
      emptyNoMatchFiles: '(No subfolders or matching files here)',
      emptyNoSubfolders: '(No subfolders here)',
      loading: 'Loading…',
      truncated: 'Directory truncated at display limit',
      cannotReadDir: 'Cannot read directory',
      alreadyTopLevel: 'Already at top level',
      enterFolderName: 'Please enter a folder name',
      cannotCreateFolder: 'Cannot create folder',
      savedToast: 'Saved: {path}',
      synctexUnavailable: 'Typst does not use SyncTeX; click the live tinymist preview on the right to jump to source.',
      channelUnavailable: 'Channel unavailable',
      sessionNonJson: 'Orca session endpoint {ep} returned non-JSON (HTTP {status})',
      sessionError: 'Orca session error: {ep}',
      sessionTimeout: 'Orca session timeout ({sec}s): {ep}',
      sessionFollowConnectFail: 'Failed to connect Orca session stream: {msg}',
      sessionFollowClosed: 'Orca session stream unavailable (session may have ended)',
      sessionFollowDisconnected: 'Orca session stream disconnected',
      hostStaleBanner: 'Typwriter host code on disk is newer than the running Orca worker. Reload Typwriter in Plugins or restart Orca.',
      hostStaleDismiss: 'Dismiss',
      switchedAgentNewChat: 'Switched to {agent} and started a new chat',
      keptLiveSessionModel: 'This chat stays on {current}; new chats will use {next}.',
      agentDefaultModel: 'the default model',
      turnDiffSummary: 'AI changed {files} file(s) (+{added} / -{removed})',
      viewDiff: 'View Diff',
      revertTurn: 'Revert Turn',
      revertedToast: 'Reverted AI edits ({files} file(s))',
      revertFailed: 'Revert failed: {err}',
      diffModalTitle: 'AI Turn File Diff',
      agentQuickSwitchLabel: 'Orca Agent',
      openInOrcaBtn: 'Orca Session Info',
      copiedOrcaId: 'Copied Orca session ID: {id}',
      noOrcaSessionYet: 'No Orca session yet — send a first message to create it.',
      closeBtn: 'Close',
      orcaDiffBtn: 'Orca Diff',
      orcaDiffTitle: "Open every changed file in Orca's native diff tab",
      orcaDiffFileTitle: "Show this file's changes in Orca's native diff tab",
      orcaDiffFailed: 'Could not open the diff in Orca: {err}'
    }
  };

  function tr(key, vars) {
    var dict = SHIM_COPY[shimLocale()] || SHIM_COPY.en;
    var s = (dict && dict[key]) || SHIM_COPY.en[key] || key;
    if (vars) {
      for (var k in vars) {
        if (Object.prototype.hasOwnProperty.call(vars, k)) {
          s = s.replace('{' + k + '}', String(vars[k]));
        }
      }
    }
    return s;
  }

  // 宿主发给这个页面的会话令牌（宿主在页面里注入 window.__TYPWRITER_TOKEN__）：JSON POST 接口
  // 都要求它出现在请求头里，否则一律 401；GET 流（SSE、文件）靠宿主种的 HttpOnly cookie。
  // 旧宿主既不注入也不校验：没有令牌就不带这个头，行为不变。
  function authHeaders() {
    var token = window.__TYPWRITER_TOKEN__;
    return typeof token === 'string' && token ? { 'x-typwriter-token': token } : {};
  }
  function jsonHeaders() {
    return Object.assign({ 'content-type': 'application/json' }, authHeaders());
  }

  // 诊断上报：把页面里的关键失败/阶段写到宿主日志（桌面端没有 DevTools，
  // 这是唯一能看到 app 侧到底卡在哪一步的通道）。
  function dbg(text) {
    try {
      send('debug:log', [String(text)]);
    } catch (e) {
      /* ignore */
    }
  }

  // ---- 单向 RPC（对应 ipcRenderer.send） ----
  function send(fn, args) {
    try {
      fetch(RPC, {
        method: 'POST',
        headers: jsonHeaders(),
        credentials: 'same-origin',
        body: JSON.stringify({ fn: fn, args: args || [], oneway: true })
      }).catch(function () {});
    } catch (e) {
      /* ignore */
    }
  }

  // ---- 请求/响应 RPC（对应 ipcRenderer.invoke） ----
  // 宿主在面板切换等瞬间可能把请求挂住（实测 iframe 重建时 settings:get 永久 pending，
  // 应用卡在启动屏）：给请求设上限，连接失败的只读请求可以重试一次。
  function fetchOnce(body, signal) {
    return fetch(RPC, {
      method: 'POST',
      headers: jsonHeaders(),
      credentials: 'same-origin',
      body: body,
      signal: signal
    }).then(function (res) {
      return res.json();
    });
  }
  // 页面级的一句话提示（宿主桥没有界面，只能自己画）：几秒后自动消失。
  function pageNotice(text, ms) {
    try {
      if (!document.body) return;
      var old = document.getElementById('typwriter-notice');
      if (old) old.remove();
      var box = document.createElement('div');
      box.id = 'typwriter-notice';
      box.setAttribute('role', 'status');
      box.style.cssText =
        'position:fixed;left:50%;bottom:28px;transform:translateX(-50%);max-width:min(720px,86vw);z-index:2147483647;' +
        'padding:10px 16px;border-radius:8px;font:13px/1.55 system-ui,sans-serif;background:#1f2430;color:#fff;' +
        'box-shadow:0 6px 24px rgba(0,0,0,.32);white-space:pre-wrap;word-break:break-word';
      box.textContent = text;
      document.body.appendChild(box);
      setTimeout(function () {
        box.remove();
      }, ms || 8000);
    } catch (e) {
      /* 画不出来也不影响调用方 */
    }
  }

  // 超时按通道分类，不再一刀切：
  //  - PATIENT：等再久也算正常（模型回话、下载、编译、用户还开着的对话框），不设超时；
  //  - IDEMPOTENT：慢查询共用原来两次尝试的 30s，避免 15s 时宿主还在算又发一次；
  //  - 其余（写入类）：超时就报错，不重发——上一次其实还在跑，重发会把一件事做两遍
  //    （润色因此报过「上一次润色还在进行」，文件操作也会重复）。
  // git：联网的（fetch/push/sync/publish/combine/clone）与会跑钩子、过滤器（Git LFS）、gpg 签名的写操作都可能远超 15s，
  // 归 PATIENT（宿主那头的 git 自带超时）；只读的 git 查询可以安全重试，归 IDEMPOTENT。
  // 学术功能：Zotero / DOI / Typst Universe 的请求要联网（宿主自带超时），归 PATIENT；
  // Local History 与模板列表是本地只读，归 IDEMPOTENT。
  var PATIENT = /^(acp:|agent:|dialog:|wordExport:|orca:|toolchain:probe|typst:(compile|resolve|lsp:start|preview:prepare|tinymist:(install|remove))|terminal:spawn|update:check|git:(fetch|fetchQuiet|push|sync|publish|combine|clone)|git:(finishCombine|cancelCombine|cancelClone|keepSide|commit|restore|switch|stage|unstage|discard|init|trustRepo|setIdentity|addRemote)$|zotero:|doi:|templates:(universeIndex|universeThumbnail|universeUnpack)$)/;
  var IDEMPOTENT = /^(fs:(read|stat|tree|treeScan|scan|probe|search|realRelative)|settings:get|window:bootstrap|shell:revealItem|terminal:available|typst:(packageFiles|tinymist:status)|acp:(detect|chats|config)|agent:(detect|listSkills|listPlugins|modelInfo|permissionGet|mcpList|zoteroToken)|git:(status|show|showAt|fileAt|log|fileLog|changesIn|changesSince|branches|remotes|identity|restoreInTheWay|recheck)|history:(list|read|all|usage)$|templates:(list|survey)$|debug:log)/;
  var pendingReads = new Map();
  function invoke(fn) {
    var args = Array.prototype.slice.call(arguments, 1);
    var body = JSON.stringify({ fn: fn, args: args });
    var patient = PATIENT.test(fn);
    var mayRetry = IDEMPOTENT.test(fn);
    var readOnly = (mayRetry && fn !== 'shell:revealItem' && fn !== 'debug:log') ||
      /^(doi:|zotero:(probe|search)$|templates:(universeIndex|universeThumbnail)$)/.test(fn);
    if (readOnly && pendingReads.has(body)) return pendingReads.get(body);
    var ctrl = !patient && typeof AbortController === 'function' ? new AbortController() : null;
    var signal = ctrl ? ctrl.signal : undefined;
    var timer = ctrl ? setTimeout(function () { ctrl.abort(); }, readOnly ? 30000 : 15000) : null;
    var result = fetchOnce(body, signal).catch(function (e) {
      if (mayRetry && !(signal && signal.aborted) && String(e).indexOf('Failed to fetch') >= 0) {
        return fetchOnce(body, signal);
      }
      throw e;
    }).then(function (r) {
      if (r && r.ok) return r.value;
      var message = (r && r.error) || 'Unknown error';
      // 宿主没有这个通道 = 界面比宿主新（宿主代码要重启 Orca 或重新加载插件才换）。
      // 调用方多半把这种错吞掉，用户只看到「点了没反应」，所以在这里说清楚。
      if (String(message).indexOf('未实现的通道') >= 0) {
        pageNotice(tr('hostNeedsRestart'));
      } else if (String(message) === 'unauthorized') {
        // 宿主每次启动换一枚新令牌：宿主重启后还开着的旧页面，从这里起每个请求都是 401
        throw new Error(tr('sessionExpired'));
      }
      // 裸错误文本：渲染端的 ipc() 会再剥一次 "Error invoking remote method" 前缀
      throw new Error(message);
    }).finally(function () {
      if (ctrl) clearTimeout(timer);
      if (readOnly) pendingReads.delete(body);
    });
    if (readOnly) pendingReads.set(body, result);
    return result;
  }

  // ---- SSE 总线：一条流扇出成多个 onX ----
  var listeners = Object.create(null);
  var bus = null;
  var connected = false;
  var resolveBusReady = null;
  var busReady;
  function resetBusReady() {
    busReady = new Promise(function (r) { resolveBusReady = r; });
  }
  resetBusReady();
  function ensureBus() {
    if (bus || typeof EventSource === 'undefined') return bus;
    var source = new EventSource('/typwriter/api/events', { withCredentials: true });
    bus = source;
    source.addEventListener('open', function () {
      if (bus !== source) return;
      connected = true;
      resolveBusReady(true);
    });
    source.addEventListener('error', function () {
      if (bus !== source) return;
      // 重连期间保留同一个未决 Promise，避免后续 error 丢掉已经在等的调用。
      if (connected) resetBusReady();
      connected = false;
      if (source.readyState === 2) bus = null; // CLOSED 不会自动重连，下次用到时重建
    });
    Object.keys(listeners).forEach(function (channel) {
      source.addEventListener(channel, listeners[channel].dispatch);
    });
    return bus;
  }
  // 尽早就连：LSP 的 initialize 回包可能在毫秒级返回，晚一步订阅就永远收不到
  ensureBus();
  /** 等到 SSE 真正连上（最多等 3s，超时也放行，避免永久卡住） */
  function busReadyOrTimeout() {
    if (connected) return Promise.resolve(true);
    ensureBus();
    var timer;
    return Promise.race([
      busReady,
      new Promise(function (r) {
        timer = setTimeout(function () {
          r(false);
        }, 3000);
      })
    ]).finally(function () { clearTimeout(timer); });
  }
  function on(channel, cb) {
    var b = ensureBus();
    if (!b) return function () {};
    var entry = listeners[channel];
    if (!entry) {
      entry = listeners[channel] = { callbacks: new Set() };
      entry.dispatch = function (e) {
        var payload;
        try {
          payload = JSON.parse(e.data);
        } catch (err) {
          return;
        }
        entry.callbacks.forEach(function (fn) {
          try {
            fn(payload);
          } catch (err) {
            console.error('[typwriter] listener failed', err);
          }
        });
      };
      b.addEventListener(channel, entry.dispatch);
    }
    entry.callbacks.add(cb);
    return function () {
      entry.callbacks.delete(cb);
    };
  }

  function noopUnsub() {
    return function () {};
  }

  // ================= 目录 / 文件选择 =================
  // 两个选择器按可用性接力：
  //   1) 宿主的原生系统对话框（dialog:openFolder / dialog:pickFile）；
  //   2) 应用内浏览器（browsePick）——只在原生对话框不可用时出场：没有桌面、远程会话、
  //      对话框程序缺失，宿主对这两个通道直接报错。
  // 用户在原生对话框里点「取消」得到的是 null：这是终局，绝不能再弹第二个选择器。
  // 应用内浏览器的数据来自宿主的 fs-browse API（POST /typwriter/api/fs-browse/list|mkdir，
  // 信封 { ok, value, error }）；「此电脑」用哨兵路径 __DRIVES__ 列出全部盘符。
  var pickSeq = 0;
  var pickActive = null;
  var BROWSE_API = '/typwriter/api/fs-browse/';
  var DRIVES = '__DRIVES__';
  // 刚点目录行进了目录：紧跟其后、落在列表同一位置上的 dblclick 不是冲那一行来的
  var DOUBLE_CLICK_MS = 350;

  /** fs-browse API：解析为信封里的 value；失败抛 Error（message 已经是给人看的一句话） */
  function browseCall(endpoint, body) {
    var ctrl = typeof AbortController === 'function' ? new AbortController() : null;
    var timer = ctrl ? setTimeout(function () { ctrl.abort(); }, 20000) : null;
    var seq = ++pickSeq;
    return fetch(BROWSE_API + endpoint, {
      method: 'POST',
      credentials: 'same-origin',
      headers: jsonHeaders(),
      signal: ctrl ? ctrl.signal : undefined,
      body: JSON.stringify(body || {})
    })
      .then(function (res) {
        return res.text().then(function (text) {
          var env;
          try {
            env = JSON.parse(text);
          } catch (e) {
            throw new Error(tr('browseNonJson', { status: res.status }));
          }
          if (env && env.ok) return env.value;
          var err = env && env.error;
          throw new Error(typeof err === 'string' ? err : String((err && err.message) || tr('requestFailed')));
        });
      })
      .catch(function (e) {
        var msg = e && e.name === 'AbortError' ? tr('requestTimeout') : String((e && e.message) || e);
        dbg('fs-browse ' + endpoint + ' #' + seq + ' FAIL ' + msg.slice(0, 300));
        throw new Error(msg);
      })
      .finally(function () {
        if (timer) clearTimeout(timer);
      });
  }

  /** pickFile 的类型过滤：平铺的 extensions，或 Electron 风格的 filters[{ extensions }]；结果是去点的小写扩展名 */
  function pickExtensions(opts) {
    var out = [];
    function add(list) {
      if (!list) return;
      if (typeof list === 'string') list = list.split(/[,;\s]+/);
      for (var i = 0; i < list.length; i++) {
        var ext = String(list[i] || '').trim().replace(/^\*?\./, '').toLowerCase();
        // 「*」等于不过滤：宿主按扩展名精确匹配，原样传过去反而一个文件都列不出来
        if (!ext || ext === '*' || out.indexOf(ext) >= 0) continue;
        out.push(ext);
      }
    }
    add(opts && opts.extensions);
    var filters = opts && opts.filters;
    if (Array.isArray(filters)) {
      for (var i = 0; i < filters.length; i++) add(filters[i] && filters[i].extensions);
    }
    return out;
  }

  function pickEl(tag, cls, text) {
    var node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text != null) node.textContent = text;
    return node;
  }

  var PICK_STYLE = [
    '.twpick-backdrop{position:fixed;inset:0;z-index:2147483000;display:flex;align-items:center;justify-content:center;',
    'background:rgba(8,10,14,.45);font:13px/1.5 system-ui,-apple-system,"Segoe UI","Microsoft YaHei",sans-serif;color:CanvasText}',
    '.twpick-panel{display:flex;flex-direction:column;width:min(720px,calc(100vw - 40px));max-height:min(78vh,760px);',
    'background:Canvas;border:1px solid ButtonBorder;border-radius:12px;box-shadow:0 18px 60px rgba(0,0,0,.38);overflow:hidden}',
    '.twpick-head{display:flex;align-items:center;gap:8px;padding:12px 14px;border-bottom:1px solid ButtonBorder}',
    '.twpick-title{flex:1;min-width:0;font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
    '.twpick-x{border:0;background:transparent;color:CanvasText;font:inherit;font-size:15px;line-height:1;padding:4px 6px;border-radius:6px;cursor:pointer;opacity:.7}',
    '.twpick-x:hover{opacity:1;background:color-mix(in srgb,CanvasText 10%,transparent)}',
    '.twpick-bar{display:flex;flex-wrap:wrap;gap:8px;padding:10px 14px;border-bottom:1px solid ButtonBorder}',
    '.twpick-input{flex:1;min-width:0;font:inherit;padding:6px 10px;border:1px solid ButtonBorder;border-radius:7px;background:Field;color:FieldText;outline:none}',
    '.twpick-input:focus{border-color:Highlight}',
    '.twpick-btn{font:inherit;padding:6px 12px;border:1px solid ButtonBorder;border-radius:7px;background:ButtonFace;color:ButtonText;cursor:pointer;white-space:nowrap}',
    '.twpick-btn:hover:not(:disabled){filter:brightness(.96)}',
    '.twpick-btn.primary{background:Highlight;border-color:Highlight;color:HighlightText;font-weight:600}',
    '.twpick-btn:disabled{opacity:.5;cursor:default}',
    '.twpick-crumbs{display:flex;flex-wrap:wrap;gap:2px;padding:8px 14px 0}',
    '.twpick-crumb{max-width:220px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;border:0;border-radius:5px;',
    'background:transparent;color:LinkText;font:inherit;font-size:12px;padding:2px 5px;cursor:pointer}',
    '.twpick-crumb:hover{background:color-mix(in srgb,CanvasText 9%,transparent)}',
    '.twpick-list{flex:1;min-height:150px;overflow:auto;padding:8px 10px 12px}',
    '.twpick-row{display:flex;align-items:center;gap:8px;width:100%;padding:6px 10px;border:0;border-radius:7px;',
    'background:transparent;color:CanvasText;font:inherit;text-align:left;cursor:pointer}',
    '.twpick-row:hover{background:color-mix(in srgb,CanvasText 9%,transparent)}',
    '.twpick-row .n{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
    '.twpick-row.hidden{opacity:.55}',
    '.twpick-empty,.twpick-loading{padding:20px 10px;color:GrayText;text-align:center}',
    '.twpick-foot{display:flex;align-items:center;gap:8px;padding:12px 14px;border-top:1px solid ButtonBorder}',
    '.twpick-msg{flex:1;min-width:0;font-size:12px;color:GrayText;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
    '.twpick-row .i{flex:0 0 auto;width:1.25em;text-align:center}',
    '.twpick-row.drive{font-weight:600}',
    '.twpick-row.sel{background:color-mix(in srgb,Highlight 22%,transparent);box-shadow:inset 0 0 0 1px Highlight}',
    '.twpick-newrow{display:flex;gap:8px;padding:10px 14px 0}'
  ].join('');

  function ensurePickStyle() {
    if (document.getElementById('tw-pick-style')) return;
    var style = document.createElement('style');
    style.id = 'tw-pick-style';
    style.textContent = PICK_STYLE;
    (document.head || document.documentElement).appendChild(style);
  }

  /**
   * 应用内浏览器。
   * @param {'folder'|'file'} mode  folder：选中「当前所在的目录」；file：选中一个文件
   * @param {string} title
   * @param {{extensions?: Array<string>, filters?: Array<{extensions?: Array<string>}>}} [opts] file 模式的类型过滤
   * @returns {Promise<string|null>} 选中的绝对路径；取消为 null
   */
  function openBrowsePicker(mode, title, opts) {
    if (pickActive) return pickActive.promise;
    if (!document.body) return Promise.resolve(null);
    ensurePickStyle();

    var fileMode = mode === 'file';
    var extensions = fileMode ? pickExtensions(opts) : [];

    var resolveFn;
    var promise = new Promise(function (resolve) {
      resolveFn = resolve;
    });

    var marked = document.activeElement;
    var state = { path: '', home: '', crumbs: [], entries: [], truncated: false };
    var valid = false; // state 是否来自一次成功的列表；失败时停在原来那个有效目录
    var loadSeq = 0; // 过期响应直接丢弃（快速连点时后发先至）
    var navigatedAt = 0; // 上一次「点目录行进入目录」的时刻
    var sawDrives = false; // 面包屑里见过「此电脑」= 宿主能列出盘符
    var selected = null; // file 模式：选中的文件
    var selRow = null;

    var overlay = pickEl('div', 'twpick-backdrop');
    var panel = pickEl('div', 'twpick-panel');
    overlay.appendChild(panel);

    var head = pickEl('div', 'twpick-head');
    head.appendChild(pickEl('span', 'twpick-title', title || (fileMode ? tr('chooseFile') : tr('chooseFolder'))));
    var closeX = pickEl('button', 'twpick-x', '✕');
    closeX.type = 'button';
    closeX.title = tr('cancel');
    head.appendChild(closeX);
    panel.appendChild(head);

    var bar = pickEl('div', 'twpick-bar');
    var upBtn = pickEl('button', 'twpick-btn', tr('upOneLevel'));
    upBtn.type = 'button';
    var pathInput = pickEl('input', 'twpick-input');
    pathInput.type = 'text';
    pathInput.spellcheck = false;
    pathInput.placeholder = tr('pathPlaceholder');
    var goBtn = pickEl('button', 'twpick-btn', tr('goBtn'));
    goBtn.type = 'button';
    var newBtn = pickEl('button', 'twpick-btn', tr('newFolderBtn'));
    newBtn.type = 'button';
    bar.appendChild(upBtn);
    bar.appendChild(pathInput);
    bar.appendChild(goBtn);
    bar.appendChild(newBtn);
    panel.appendChild(bar);

    // 「新建文件夹」的行内表单。不用 window.prompt：嵌入式浏览器里它会被拦掉，或者画到视口外
    var newrow = pickEl('div', 'twpick-newrow');
    newrow.style.display = 'none';
    var newName = pickEl('input', 'twpick-input');
    newName.type = 'text';
    newName.placeholder = tr('newFolderPlaceholder');
    newName.maxLength = 255;
    var createBtn = pickEl('button', 'twpick-btn primary', tr('createBtn'));
    createBtn.type = 'button';
    var newCancel = pickEl('button', 'twpick-btn', tr('cancel'));
    newCancel.type = 'button';
    newrow.appendChild(newName);
    newrow.appendChild(createBtn);
    newrow.appendChild(newCancel);
    panel.appendChild(newrow);

    var crumbs = pickEl('div', 'twpick-crumbs');
    panel.appendChild(crumbs);

    var list = pickEl('div', 'twpick-list');
    panel.appendChild(list);

    var foot = pickEl('div', 'twpick-foot');
    var msg = pickEl('span', 'twpick-msg', '');
    var cancelBtn = pickEl('button', 'twpick-btn', tr('cancel'));
    cancelBtn.type = 'button';
    var okBtn = pickEl('button', 'twpick-btn primary', fileMode ? tr('selectThisFile') : tr('selectThisFolder'));
    okBtn.type = 'button';
    foot.appendChild(msg);
    foot.appendChild(cancelBtn);
    foot.appendChild(okBtn);
    panel.appendChild(foot);

    function finish(value) {
      if (!pickActive) return;
      pickActive = null;
      loadSeq++; // 还在路上的列表响应不再有人接
      document.removeEventListener('keydown', onKey, true);
      try {
        overlay.remove();
      } catch (e) {
        /* ignore */
      }
      if (marked && typeof marked.focus === 'function') {
        try {
          marked.focus();
        } catch (e) {
          /* ignore */
        }
      }
      resolveFn(value);
    }

    function onKey(e) {
      if (e.key !== 'Escape') return;
      e.preventDefault();
      e.stopPropagation();
      // 「新建文件夹」的表单开着：Esc 只收起它，不关整个选择器
      if (newrow.style.display !== 'none') hideNewRow();
      else finish(null);
    }

    function setMsg(text) {
      msg.textContent = text || '';
      msg.title = text || ''; // 页脚只显示一行，放不下的报错悬停可读
    }

    function atDrives() {
      return state.path === DRIVES;
    }

    /** folder 模式要一个「成功列出的目录」，file 模式要一个选中的文件；「此电脑」本身不能选 */
    function refreshOk() {
      var inFolder = valid && Boolean(state.path) && !atDrives();
      okBtn.disabled = fileMode ? !selected : !inFolder;
      newBtn.disabled = !inFolder;
    }

    function renderCrumbs() {
      crumbs.textContent = '';
      var trail = Array.isArray(state.crumbs) ? state.crumbs : [];
      for (var i = 0; i < trail.length; i++) {
        (function (crumb) {
          var b = pickEl('button', 'twpick-crumb', crumb.name || crumb.path);
          b.type = 'button';
          b.title = crumb.path;
          b.addEventListener('click', function () {
            go(crumb.path);
          });
          crumbs.appendChild(b);
        })(trail[i]);
      }
    }

    function emptyText() {
      if (!valid) return tr('emptyUnreadableDir');
      if (atDrives()) return tr('emptyNoDrives');
      return fileMode ? tr('emptyNoMatchFiles') : tr('emptyNoSubfolders');
    }

    function renderEntries() {
      list.textContent = '';
      selRow = null;
      var entries = Array.isArray(state.entries) ? state.entries : [];
      if (!entries.length) {
        list.appendChild(pickEl('div', 'twpick-empty', emptyText()));
        return;
      }
      var drives = atDrives();
      for (var i = 0; i < entries.length; i++) {
        (function (entry) {
          var isFile = entry.kind === 'file';
          var row = pickEl('button', 'twpick-row' + (entry.hidden ? ' hidden' : '') + (!isFile && drives ? ' drive' : ''));
          row.type = 'button';
          row.title = entry.path;
          row.appendChild(pickEl('span', 'i', isFile ? '📄' : drives ? '💽' : '📁'));
          row.appendChild(pickEl('span', 'n', entry.name));
          // 单击即进目录，也就是双击的第一下。第二下浏览器标成 detail=2：此时列表已经换成
          // 新目录，同一位置上是别的行——那一下不能算（键盘触发的 click 没有 detail，照常）
          row.addEventListener('click', function (e) {
            if (e.detail > 1) return;
            if (isFile) select(entry, row);
            else {
              navigatedAt = Date.now();
              go(entry.path);
            }
          });
          if (isFile) {
            row.addEventListener('dblclick', function (e) {
              e.preventDefault();
              if (Date.now() - navigatedAt < DOUBLE_CLICK_MS) return;
              finish(entry.path);
            });
          }
          list.appendChild(row);
        })(entries[i]);
      }
    }

    function select(entry, row) {
      if (selRow === row) return;
      if (selRow) selRow.classList.remove('sel');
      selRow = row;
      row.classList.add('sel');
      selected = entry;
      refreshOk();
    }

    function showLoading() {
      list.textContent = '';
      list.appendChild(pickEl('div', 'twpick-loading', tr('loading')));
    }

    function go(path) {
      if (!pickActive) return; // 选择器已经关了（比如建文件夹的路上被取消）：别再往一张撤掉的界面上画
      var target = String(path == null ? '' : path).trim();
      var seq = ++loadSeq;
      showLoading();
      setMsg('');
      hideNewRow();
      selected = null;
      refreshOk();
      var body = { mode: mode, extensions: extensions };
      if (target) body.path = target;
      browseCall('list', body).then(
        function (listing) {
          if (seq !== loadSeq) return;
          state = {
            path: listing.path || target,
            home: listing.home || state.home,
            crumbs: Array.isArray(listing.crumbs) ? listing.crumbs : [],
            entries: Array.isArray(listing.entries) ? listing.entries : [],
            truncated: Boolean(listing.truncated)
          };
          valid = true;
          for (var i = 0; i < state.crumbs.length; i++) {
            if (state.crumbs[i] && state.crumbs[i].path === DRIVES) sawDrives = true;
          }
          pathInput.value = atDrives() ? '' : state.path;
          renderCrumbs();
          renderEntries();
          refreshOk();
          if (state.truncated) setMsg(tr('truncated'));
        },
        function (err) {
          if (seq !== loadSeq) return;
          // 输错路径：退回显示原来那个有效目录，「选择」仍指向它；一开始就失败则是空壳，靠输入框重试
          pathInput.value = atDrives() ? '' : state.path || target;
          renderCrumbs();
          renderEntries();
          refreshOk();
          setMsg((err && err.message) || tr('cannotReadDir'));
        }
      );
    }

    function goUp() {
      var trail = state.crumbs || [];
      // 面包屑的倒数第二项就是父级（盘符根的上一级是「此电脑」）
      if (trail.length >= 2) return go(trail[trail.length - 2].path);
      if (atDrives()) return setMsg(tr('alreadyTopLevel'));
      var p = String(state.path || '');
      var cut = Math.max(p.lastIndexOf('/'), p.lastIndexOf('\\'));
      if (cut > 0) {
        var parent = p.slice(0, cut);
        // 「C:\」去掉分隔符只剩盘符：盘符根的上一级只能是「此电脑」
        if (/^[A-Za-z]:$/.test(parent)) {
          if (sawDrives) return go(DRIVES);
          return setMsg(tr('alreadyTopLevel'));
        }
        return go(parent);
      }
      setMsg(tr('alreadyTopLevel'));
    }

    function hideNewRow() {
      newrow.style.display = 'none';
      newName.value = '';
    }

    function openNewRow() {
      newName.value = '';
      newrow.style.display = 'flex';
      newName.focus();
    }

    function createFolder() {
      if (createBtn.disabled) return; // 已经在创建：连按回车/双击「创建」只建一次
      var name = newName.value.trim();
      if (!name) {
        setMsg(tr('enterFolderName'));
        newName.focus();
        return;
      }
      createBtn.disabled = true;
      browseCall('mkdir', { parent: state.path, name: name }).then(
        function (made) {
          createBtn.disabled = false;
          // 建好就直接进去：路径栏显示的就是这个新文件夹
          go(made && made.path);
        },
        function (err) {
          createBtn.disabled = false;
          setMsg((err && err.message) || tr('cannotCreateFolder'));
          newName.focus();
        }
      );
    }

    upBtn.addEventListener('click', goUp);
    goBtn.addEventListener('click', function () {
      go(pathInput.value);
    });
    pathInput.addEventListener('keydown', function (e) {
      if (e.key === 'Enter') {
        e.preventDefault();
        go(pathInput.value);
      }
    });
    newBtn.addEventListener('click', openNewRow);
    createBtn.addEventListener('click', createFolder);
    newCancel.addEventListener('click', hideNewRow);
    newName.addEventListener('keydown', function (e) {
      if (e.key === 'Enter') {
        e.preventDefault();
        createFolder();
      }
    });
    okBtn.addEventListener('click', function () {
      // 按钮的禁用状态就是全部规则（见 refreshOk）；这里只是不让程序化点击绕过去
      if (okBtn.disabled) return;
      finish(fileMode ? selected.path : state.path);
    });
    cancelBtn.addEventListener('click', function () {
      finish(null);
    });
    closeX.addEventListener('click', function () {
      finish(null);
    });
    overlay.addEventListener('mousedown', function (e) {
      if (e.target === overlay) finish(null);
    });
    document.addEventListener('keydown', onKey, true);

    pickActive = { promise: promise, finish: finish };
    document.body.appendChild(overlay);

    refreshOk();
    // 起点交给宿主：它从「当前打开的论文目录」起步（与原生对话框的 defaultPath 一致），没有则取 home。
    // 页面启动时记下的目录会过期——换文件夹不重载页面——所以不在这里自己传。
    go('');

    setTimeout(function () {
      pathInput.focus();
      if (typeof pathInput.select === 'function') pathInput.select();
    }, 0);

    return promise;
  }

  /**
   * 应用内选择器：folder 模式选目录，file 模式选文件（opts.extensions / opts.filters 限定类型）。
   * 解析为绝对路径；取消或画不出界面为 null。已经有一个选择器开着时不再新开，返回那一个的结果。
   */
  function browsePick(mode, title, opts) {
    var label = typeof title === 'string' && title.trim() ? title.trim() : '';
    try {
      return openBrowsePicker(mode, label, opts).catch(function (e) {
        dbg('browsePick failed: ' + String((e && e.message) || e));
        return null;
      });
    } catch (e) {
      // 画不出界面（没有 body 等）：当作没选
      dbg('browsePick threw: ' + String((e && e.message) || e));
      return Promise.resolve(null);
    }
  }

  /**
   * 选目录：先弹宿主的原生系统对话框；只有它报错（没有桌面 / 远程会话，原生对话框不可用）
   * 才退到应用内浏览器。解析为绝对路径；取消、不可用为 null，永不 reject。
   */
  function chooseDirectory(title) {
    var label = typeof title === 'string' && title.trim() ? title.trim() : tr('choosePaperFolder');
    return invoke('dialog:openFolder', { title: label })
      .then(function (picked) {
        // 原生对话框的结果就是终局：null 是用户点了取消，不再弹第二个选择器
        return typeof picked === 'string' && picked ? picked : null;
      })
      .catch(function () {
        return browsePick('folder', label);
      });
  }

  // ms 不传是 3 秒；要让人看清的一长串（会话 ID、失败原因）由调用方给长一点
  function showToast(text, ms) {
    try {
      var el = document.createElement('div');
      el.setAttribute('role', 'status');
      el.textContent = text;
      el.style.cssText =
        'position:fixed;left:50%;bottom:28px;transform:translateX(-50%);z-index:2147483647;' +
        'max-width:70vw;padding:8px 14px;border-radius:8px;background:rgba(20,22,26,.92);' +
        'color:#fff;font:12px/1.5 system-ui,sans-serif;box-shadow:0 6px 24px rgba(0,0,0,.35);' +
        'pointer-events:none;word-break:break-all;';
      document.body.appendChild(el);
      setTimeout(function () {
        el.remove();
      }, ms || 3000);
    } catch {
      /* 没有 body 就算了 */
    }
  }

  function showNewWindowUnavailable() {
    var messages = {
      en: 'Opening a new Typwriter window is not supported in Orca. Use File → Open Folder instead.',
      'zh-Hans': 'Orca 不支持打开新的写作台窗口。请使用「文件 → 打开文件夹」。',
      'zh-Hant': 'Orca 不支援開啟新的寫作台視窗。請使用「檔案 → 開啟資料夾」。',
      de: 'Orca unterstützt keine neuen Typwriter-Fenster. Verwenden Sie stattdessen „Datei → Ordner öffnen“.',
      'pt-BR': 'O Orca não permite abrir uma nova janela do Typwriter. Use Arquivo → Abrir pasta.'
    };
    showToast(messages[document.documentElement.lang] || messages.en);
  }

  // ================= window.texpileNative =================
  window.texpileNative = {
    // 必须是同步的：Texpile 在首帧之前就读它（openWorkspace.ts 的 bootOpen）
    // 「润色」入口已下线：这条通路要起一个临时 ACP 会话、跑完整轮才有结果，慢且不稳。
    // 选中文字的改写统一走 AGENT 面板（划选 → 交给 AGENT 修改）。代理名单固定成空，
    // 润色菜单整块不出现；用户设置里留着的旧值不动，将来要恢复只需删掉这段。
    get bootstrap() {
      var b = window.__TEXPILE_BOOTSTRAP__ || { open: null, settings: {} };
      var s = b.settings;
      if (s && Array.isArray(s.refineAgents) && s.refineAgents.length === 0) return b;
      return Object.assign({}, b, { settings: Object.assign({}, s || {}, { refineAgents: [] }) });
    },

    // ---- 会话 / 设置 / 窗口 ----
    openFolder: function () {
      // 开始页/文件菜单的「打开文件夹」：原生系统对话框，不可用时才是应用内浏览器
      return chooseDirectory(tr('choosePaperFolder'));
    },
    pickFolder: function (title) {
      return chooseDirectory(title || tr('chooseFolder'));
    },
    // 参数既可以是标题字符串，也可以是 { title, filters, extensions }（比如定位可执行文件时）
    pickFile: function (opts) {
      var normalized = typeof opts === 'string' ? { title: opts } : opts || {};
      return invoke('dialog:pickFile', normalized)
        .then(function (picked) {
          // 与目录一样：原生对话框返回 null 就是用户取消，不再弹第二个选择器
          return typeof picked === 'string' && picked ? picked : null;
        })
        .catch(function () {
          return browsePick('file', normalized.title, normalized);
        });
    },
    // Typst 导出（PDF/PNG/SVG）先问「存到哪」：file 走原生保存对话框，folder 复用目录选择器。
    // Texpile 用 exportTargetAvailable() 判断这个函数在不在，所以必须一直有定义。
    pickExportTarget: function (req) {
      var kind = (req && req.kind) || 'file';
      if (kind === 'folder') {
        return chooseDirectory((req && req.title) || tr('chooseExportDir'));
      }
      return invoke('dialog:saveFile', {
        defaultPath: (req && req.defaultPath) || '',
        title: (req && req.title) || tr('saveTitle'),
        extension: (req && req.extension) || 'pdf'
      }).catch(function () {
        return null;
      });
    },
    // 全局 snippets 文件：Electron 版有独立文件；插件版没有这个入口。返回空实现，
    // 否则调用方的 ?.readGlobal() 会在 bridge 存在但方法缺失时抛 TypeError（host.log 里刷屏）。
    readGlobal: function () {
      return Promise.resolve(null);
    },
    onGlobalChanged: function () {
      return function () {};
    },
    getSettings: function () {
      return invoke('settings:get');
    },
    setSettings: function (partial) {
      return invoke('settings:set', partial);
    },
    replaceSettings: function (full) {
      return invoke('settings:replace', full);
    },
    claimWorkspace: function (root, kind) {
      return invoke('workspace:claim', root, kind);
    },
    releaseWorkspace: function () {
      return invoke('workspace:release');
    },
    claimStartupTasks: function () {
      return invoke('session:claimStartupTasks');
    },
    setZoomFactor: function (f) {
      return Promise.resolve(f);
    },
    windowGlassWorks: function () {
      return Promise.resolve(false);
    },
    setWindowGlass: function () {
      return Promise.resolve(false);
    },
    setNativeAppearance: function () {},
    newWindow: function () {
      showNewWindowUnavailable();
      return Promise.resolve();
    },
    openFolderNewWindow: function () {
      showNewWindowUnavailable();
      return Promise.resolve(null);
    },
    revealItem: function (path) {
      return invoke('shell:revealItem', path).catch(function () {
        return { ok: false };
      });
    },

    // ---- 文件系统 ----
    fsScan: function (root, exts) {
      return invoke('fs:scan', root, exts);
    },
    fsTree: function (root) {
      return invoke('fs:tree', root);
    },
    fsTreeScan: function (root, exts) {
      return invoke('fs:treeScan', root, exts);
    },
    fsRead: function (path) {
      return invoke('fs:read', path);
    },
    // 保存命令 / Ctrl+S 之后出片：让宿主把磁盘上的 PDF 重新生成一次并返回结果（自动保存不经过这里）
    compileProject: function (path) {
      return invoke('typst:compile', { path: path });
    },
    fsWrite: function (path, content) {
      return invoke('fs:write', path, content);
    },
    fsWriteBinary: function (path, bytes) {
      var data = new Uint8Array(bytes);
      var chunks = [];
      for (var i = 0; i < data.length; i += 8192) {
        chunks.push(String.fromCharCode.apply(null, data.subarray(i, i + 8192)));
      }
      return invoke('fs:writeBinary', path, { base64: btoa(chunks.join('')) });
    },
    // 保存 PDF（Texpile 的 PDF 工具栏「保存 PDF」→ savePdfBytes）：
    // 优先系统「另存为」对话框（File System Access API，用户自选位置与文件名）；
    // 不支持或被拒时回落到宿主路由 /typwriter/api/pdf-save，写进当前论文目录。
    // 用户主动取消（AbortError）不回落——那就是不想要这个文件。
    savePdfBytes: async function (body) {
      var name = (body && body.defaultName) || 'document.pdf';
      var src = body && body.bytes;
      if (!src) return { saved: false };
      var data = src instanceof Uint8Array ? src : new Uint8Array(src);
      try {
        if (typeof window.showSaveFilePicker === 'function') {
          var handle = await window.showSaveFilePicker({
            suggestedName: name,
            types: [{ description: 'PDF', accept: { 'application/pdf': ['.pdf'] } }]
          });
          var writable = await handle.createWritable();
          await writable.write(data);
          await writable.close();
          showToast(tr('savedToast', { path: handle.name }));
          return { saved: true, path: handle.name };
        }
      } catch (e) {
        if (e && e.name === 'AbortError') return { saved: false };
        // 其余（自定义协议下 NotAllowed/SecurityError）走回落
      }
      try {
        var res = await fetch('/typwriter/api/pdf-save?name=' + encodeURIComponent(name), {
          method: 'POST',
          headers: authHeaders(),
          body: data
        });
        var out = await res.json().catch(function () {
          return null;
        });
        if (out && out.saved) {
          showToast(tr('savedToast', { path: out.path }));
          return out;
        }
        return { saved: false, error: (out && out.error) || 'HTTP ' + res.status };
      } catch (e) {
        return { saved: false, error: String((e && e.message) || e) };
      }
    },

    fsStat: function (path) {
      return invoke('fs:stat', path);
    },
    fsProbe: function (path) {
      return invoke('fs:probe', path);
    },
    fsOp: function (body) {
      return invoke('fs:op', body);
    },
    fsTrash: function (body) {
      return invoke('fs:trash', body);
    },
    fsPurgeUndo: function (root) {
      return invoke('fs:purgeUndo', root);
    },
    fsSearch: function (root, q, regex, caseSensitive) {
      return invoke('fs:search', root, q, regex, caseSensitive);
    },
    fsRealRelative: function (root, rel) {
      return invoke('fs:realRelative', root, rel);
    },
    fsFormatLatex: function (path, text) {
      return invoke('fs:formatLatex', path, text);
    },
    // 目录监视：外部改动（Orca Agent / 其他编辑器写文件）由宿主的 fs.watch 合并后下发
    onWorkspaceFsChanged: function (cb) {
      return on('workspace:fs-changed', function (changes) {
        if (typeof cb === 'function') cb(Array.isArray(changes) ? changes : []);
      });
    },

    // ---- Git：源代码管理面板、文件树徽标与历史 ----
    // 参数顺序与 Texpile electron/preload.ts 完全一致（应用包按它编译）；宿主是 src/orca/orca-git.js 的沙箱引擎：
    // 根目录与每个文件路径都限制在已打开的工作区内（越界即 EACCES），分支名 / 版本号 / 远端名先校验再进 argv。
    gitStatus: function (root) {
      return invoke('git:status', root);
    },
    gitShow: function (path) {
      return invoke('git:show', path);
    },
    gitShowAt: function (path, ref) {
      return invoke('git:showAt', path, ref);
    },
    gitFileAt: function (root, path, ref) {
      return invoke('git:fileAt', root, path, ref);
    },
    gitLog: function (root, limit) {
      return invoke('git:log', root, limit == null ? null : limit);
    },
    // 一个文件的历史（跨重命名跟随）：{ ok, entries, hasMore }，每个版本带上它当时的路径
    gitFileLog: function (root, path, limit) {
      return invoke('git:fileLog', root, path, limit == null ? null : limit);
    },
    gitChangesIn: function (root, hash) {
      return invoke('git:changesIn', root, hash);
    },
    gitChangesSince: function (root, hash) {
      return invoke('git:changesSince', root, hash);
    },
    gitInit: function (dir) {
      return invoke('git:init', dir);
    },
    gitStage: function (root, paths) {
      return invoke('git:stage', root, Array.isArray(paths) ? paths : []);
    },
    gitUnstage: function (root, paths) {
      return invoke('git:unstage', root, Array.isArray(paths) ? paths : []);
    },
    gitDiscard: function (root, paths) {
      return invoke('git:discard', root, Array.isArray(paths) ? paths : []);
    },
    gitCommit: function (root, message) {
      return invoke('git:commit', root, message);
    },
    gitRestore: function (root, hash, message) {
      return invoke('git:restore', root, hash, message);
    },
    gitRestoreInTheWay: function (root, hash) {
      return invoke('git:restoreInTheWay', root, hash);
    },
    gitIdentity: function (root) {
      return invoke('git:identity', root);
    },
    gitSetIdentity: function (root, name, email) {
      return invoke('git:setIdentity', root, name, email);
    },
    gitBranches: function (root) {
      return invoke('git:branches', root);
    },
    gitSwitch: function (root, name) {
      return invoke('git:switch', root, name);
    },
    gitRemotes: function (root) {
      return invoke('git:remotes', root);
    },
    gitAddRemote: function (root, name, url) {
      return invoke('git:addRemote', root, name, url);
    },
    gitFetch: function (root) {
      return invoke('git:fetch', root);
    },
    gitFetchQuiet: function (root) {
      return invoke('git:fetchQuiet', root);
    },
    gitSync: function (root, message) {
      return invoke('git:sync', root, message == null ? '' : message);
    },
    gitPublish: function (root, remote) {
      return invoke('git:publish', root, remote);
    },
    // 把当前分支上传到它已跟踪的上游（只上传：不 fetch、不合并、不强制）-> { ok, failure?, remote? }
    gitPush: function (root) {
      return invoke('git:push', root);
    },
    // git clone 到 <parent>/<name> -> { ok, path?, failure? }；进度经 onGitCloneProgress 下发。
    // shallow：只取最新一版（模板的历史本来就不带走）。parent 必须在已打开的工作区内。
    gitClone: function (url, parent, name, opts) {
      return invoke('git:clone', url, parent, name, opts);
    },
    // 停下正在进行的 clone；git 会删掉它已下载的部分
    gitCancelClone: function () {
      return invoke('git:cancelClone');
    },
    // 正在进行的 clone 的阶段与百分比；返回取消订阅函数
    onGitCloneProgress: function (cb) {
      return on('git:cloneProgress', function (p) {
        if (typeof cb === 'function') cb(p && typeof p === 'object' ? p : {});
      });
    },
    gitTrustRepo: function (root) {
      return invoke('git:trustRepo', root);
    },
    gitCombine: function (root, message) {
      return invoke('git:combine', root, message == null ? '' : message);
    },
    gitFinishCombine: function (root) {
      return invoke('git:finishCombine', root);
    },
    gitCancelCombine: function (root) {
      return invoke('git:cancelCombine', root);
    },
    gitKeepSide: function (root, path, side) {
      return invoke('git:keepSide', root, path, side);
    },
    gitRecheck: function () {
      return invoke('git:recheck');
    },

    // ---- Local History：每次保存留一份副本，放在插件自己的数据目录（不是项目里）----
    // 没有 git 的文件夹也有历史；副本由窗口交过来（宿主不读被跟踪的文件），路径限制在已打开的工作区内。
    localHistoryAdd: function (path, content, source) {
      return invoke('history:add', path, content, source);
    },
    localHistoryList: function (path) {
      return invoke('history:list', path);
    },
    localHistoryRead: function (path, id) {
      return invoke('history:read', path, id);
    },
    localHistoryRemove: function (path, id) {
      return invoke('history:remove', path, id);
    },
    localHistoryRename: function (path, id, label) {
      return invoke('history:rename', path, id, label);
    },
    localHistoryRemoveAll: function () {
      return invoke('history:removeAll');
    },
    localHistoryMove: function (from, to) {
      return invoke('history:move', from, to);
    },
    localHistoryUsage: function () {
      return invoke('history:usage');
    },
    localHistoryAll: function (root) {
      return invoke('history:all', root);
    },

    // ---- Orca 原生界面 ----
    // 不带路径：工作树里 git 改动过的全部文件在 Orca 的 Diff 标签页打开；带绝对路径：只看这一个文件
    openOrcaDiff: function (filePath) {
      return invoke('orca:openDiff', typeof filePath === 'string' && filePath ? filePath : null);
    },
    // 切换 Orca 侧栏的 Source Control（需要 worker 接上宿主；接不上时返回 { ok: false }）
    openOrcaSourceControl: function () {
      return invoke('orca:openSourceControl');
    },

    // SyncTeX 是 LaTeX 专有；Typst 没有对应数据。
    // 但 Typst 的"点 PDF 跳源码"由 tinymist 预览经 LSP 提供，不走这里。
    // 返回一个明确的错误，避免调用处拿到 "is not a function" 的模糊异常。
    synctex: function () {
      return Promise.resolve({
        ok: false,
        error: tr('synctexUnavailable')
      });
    }
  };

  // ================= window.texpileTerminal =================
  window.texpileTerminal = {
    available: function () {
      return invoke('terminal:available');
    },
    spawn: function (opts) {
      return invoke('terminal:spawn', opts);
    },
    write: function (id, data) {
      send('terminal:input', [{ id: id, data: data }]);
    },
    resize: function (id, cols, rows) {
      send('terminal:resize', [{ id: id, cols: cols, rows: rows }]);
    },
    kill: function (id) {
      send('terminal:kill', [{ id: id }]);
    },
    interrupt: function (id) {
      return invoke('terminal:interrupt', { id: id });
    },
    onData: function (cb) {
      return on('terminal:data', cb);
    },
    onExit: function (cb) {
      return on('terminal:exit', cb);
    }
  };

  // ================= 其余全局：能省则省，但不留 undefined 引发崩溃 =================
  window.texpileUpdates = {
    check: function () {
      return invoke('update:check');
    },
    installNow: function () {
      return Promise.resolve();
    },
    onStatus: noopUnsub
  };

  // Typst：LSP（补全/诊断/悬停）+ 实时预览（点击跳转来自 tinymist 的预览页）
  window.texpileTypst = {
    resolve: function () {
      return invoke('typst:resolve').catch(function () {
        return null;
      });
    },
    tinymistStatus: function () {
      return invoke('typst:tinymist:status').catch(function () {
        return { pinned: '', supported: false, installed: null, step: null };
      });
    },
    installTinymist: function () {
      return invoke('typst:tinymist:install');
    },
    cancelTinymistInstall: function () {
      send('typst:tinymist:cancel', []);
    },
    removeTinymist: function () {
      return invoke('typst:tinymist:remove');
    },
    // 安装进度/结果：宿主在同一个 SSE 上广播，所有窗口看到的是同一次安装
    onTinymistProgress: function (cb) {
      return on('typst:tinymist:progress', cb);
    },
    onTinymistFinished: function (cb) {
      return on('typst:tinymist:finished', cb);
    },
    onInstallProgress: noopUnsub,

    // ---- LSP：裸 JSON 字符串双向 ----
    // startLsp 先等 SSE 连上再起服务，否则 initialize 的回包会在订阅生效前到达而丢失
    startLsp: function (root) {
      return busReadyOrTimeout().then(function () {
        return invoke('typst:lsp:start', root);
      });
    },
    send: function (json) {
      send('typst:lsp:send', [json]);
    },
    stopLsp: function () {
      send('typst:lsp:stop', []);
    },
    onMessage: function (cb) {
      return on('typst:lsp:message', cb);
    },
    onExit: function (cb) {
      return on('typst:lsp:exit', cb);
    },

    // ---- 实时预览 ----
    // host 形如 "127.0.0.1:23625"；直接返回它自己的页面地址
    preparePreview: function (host, background, foreground, scrollbarThumb, scrollbarRadius, dark) {
      return invoke('typst:preview:prepare', {
        host: host,
        origin: window.location.origin,
        background: background,
        foreground: foreground,
        scrollbarThumb: scrollbarThumb,
        scrollbarRadius: scrollbarRadius,
        dark: dark
      });
    },
    releasePreview: function () {
      send('typst:preview:release', []);
    },
    previewPageHtml: function (host) {
      return invoke('typst:preview:pageHtml', { host: host });
    },
    prepareGuestPreview: function () {
      return Promise.resolve({ ok: false, error: 'unsupported' });
    },
    relayOpen: function () {},
    relaySend: function () {},
    relayClose: function () {},
    onRelayEvent: noopUnsub,

    // ---- 工具链探测（偏好设置用，缺了不影响编辑） ----
    probeToolchain: function () {
      return invoke('toolchain:probe').then(function (v) {
        // 契约是数组；宿主异常时也返回数组，否则 Preferences 的 each 会炸
        return Array.isArray(v) ? v : [];
      });
    },
    onProbeResult: noopUnsub,
    distros: function () {
      return invoke('toolchain:distros').then(function (v) {
        return Array.isArray(v) ? v : [];
      });
    },
    texBib: function () {
      return Promise.resolve(null);
    },
    packageFiles: function (spec) {
      return invoke('typst:packageFiles', spec).catch(function () {
        return null;
      });
    },
    dirForms: function (entry) {
      return invoke('toolchain:dirForms', entry).catch(function () {
        // 宿主没有这个通道时，至少给出能渲染的形状
        return { absolute: String(entry || ''), relative: null, exists: false, real: String(entry || '') };
      });
    }
  };

  // Texpile 的代码片段面板会按方法名逐个调用（PreferencesDialog 的 readGlobal/onGlobalChanged、
  // WorkspaceView 的 reloadProjectState 的 readPackages/locations）。`?.` 只挡得住对象为 null，
  // 挡不住「对象在、方法没了」——缺一个就抛 TypeError，偏好设置初始化直接失败（issue #23）。
  // 所以这里按契约给全空实现：语义上「没有代码片段」。
  window.texpileSnippets = {
    list: function () {
      return Promise.resolve([]);
    },
    readGlobal: function () {
      return Promise.resolve(null);
    },
    readPackages: function () {
      return Promise.resolve({ global: {}, project: {} });
    },
    locations: function () {
      return Promise.resolve({ snippets: null, packages: null });
    },
    onGlobalChanged: function () {
      return function () {};
    }
  };
  // Zotero 引用，经 Better BibTeX 的本机服务（宿主 src/host/zotero.js）：页面自己的 CSP 连不上那个端口，所以由宿主代为请求
  window.texpileZotero = {
    // Zotero 在不在、装没装 Better BibTeX -> { ok, running, bbt }
    probe: function () {
      return invoke('zotero:probe');
    },
    // 文献库匹配（带 citekey），供应用内选择框 -> { ok, items } | { ok: false, error }
    search: function (query) {
      return invoke('zotero:search', { query: query });
    },
    // 选中的条目导出为 bib 文本，经指定的 BBT 转换器 -> { ok, bib }
    exportBib: function (keys, translator) {
      return invoke('zotero:export', { keys: Array.isArray(keys) ? keys : [], translator: translator });
    }
  };

  // 按 DOI / ISBN / PMID 引用（宿主 src/host/doi.js）
  window.texpileDoi = {
    lookup: function (doi) {
      return invoke('doi:lookup', { doi: doi });
    },
    search: function (query) {
      return invoke('doi:search', { query: query });
    },
    isbn: function (isbn) {
      return invoke('doi:isbn', { isbn: isbn });
    },
    pmid: function (pmid) {
      return invoke('doi:pmid', { pmid: pmid });
    }
  };

  // 模板：用户自己保存的（在插件数据目录下）与 Typst Universe 画廊（宿主 src/host/templates.js）。
  // 画廊只在打开时才联网；缩略图与所选模板的下载都由宿主代劳。
  window.texpileTemplates = {
    list: function () {
      return invoke('templates:list');
    },
    // 项目的文件与大小，略过忽略目录；到文件数上限为止 -> { files, truncated, limit }
    survey: function (root) {
      return invoke('templates:survey', root);
    },
    save: function (req) {
      return invoke('templates:save', req);
    },
    update: function (id, name, description) {
      return invoke('templates:update', { id: id, name: name, description: description });
    },
    remove: function (id) {
      return invoke('templates:delete', id);
    },
    // 把模板复制进 root，保留已有文件；解析为 main 文件的绝对路径
    apply: function (id, root) {
      return invoke('templates:apply', { id: id, root: root });
    },
    // 一个空目录，模板先解到这里再加入项目
    stage: function () {
      return invoke('templates:stage');
    },
    adopt: function (dir, root) {
      return invoke('templates:adopt', { dir: dir, root: root });
    },
    discard: function (dir) {
      return invoke('templates:discard', dir);
    },
    // 联网：画廊打开时才调用
    universeIndex: function () {
      return invoke('templates:universeIndex');
    },
    universeThumbnail: function (name, version) {
      return invoke('templates:universeThumbnail', { name: name, version: version }).then(function (result) {
        if (!result || !result.ok || !result.bytes || typeof result.bytes.base64 !== 'string') return result;
        var raw = atob(result.bytes.base64);
        var bytes = new Uint8Array(raw.length);
        for (var i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
        return Object.assign({}, result, { bytes: bytes });
      });
    },
    // 下载一个 Universe 模板并复制进暂存目录 -> { entryPath }
    universeUnpack: function (name, version, dir) {
      return invoke('templates:universeUnpack', { name: name, version: version, dir: dir });
    }
  };

  // ================= window.texpileAcp：底部 Agent 面板（这里接的是 DSH） =================
  window.texpileAcp = {
    detect: function () {
      return invoke('acp:detect').catch(function () {
        return { dsh: false };
      });
    },
    start: function () {
      return invoke('acp:start');
    },
    // 后台预拉起 dsh（面板没开也拉），打开面板时免 9-16s 冷启动
    prewarm: function () {
      return invoke('acp:prewarm').catch(function () {
        return { ok: false };
      });
    },
    prompt: function (blocks) {
      return invoke('acp:prompt', blocks);
    },
    cancel: function () {
      send('acp:cancel', []);
    },
    answer: function (id, optionId) {
      send('acp:answer', [{ id: id, optionId: optionId }]);
    },
    setConfig: function (configId, value) {
      return invoke('acp:config', { configId: configId, value: value });
    },
    chats: function () {
      return invoke('acp:chats').catch(function () {
        return [];
      });
    },
    openChat: function (id) {
      return invoke('acp:openChat', id);
    },
    close: function () {
      send('acp:close', []);
    },
    onEvent: function (cb) {
      return on('acp:event', cb);
    }
  };

  // 润色代理（Refine）：DSH 走 `--profile headless`，prompt 进、文本出
  window.texpileAgent = {
    detect: function () {
      return invoke('agent:detect').catch(function () {
        return {};
      });
    },
    // 预设选择器用：读本机 DSH 的技能 / 插件清单
    listSkills: function () {
      return invoke('agent:listSkills').catch(function () {
        return { ok: false, skills: [] };
      });
    },
    listPlugins: function () {
      return invoke('agent:listPlugins').catch(function () {
        return { ok: false, plugins: [] };
      });
    },
    // 模型 / 思考强度（AGENT 工具栏）
    modelInfo: function () {
      return invoke('agent:modelInfo').catch(function () {
        return { ok: false, models: [], current: { provider: null, model: null, reasoningEffort: null }, efforts: [] };
      });
    },
    setModel: function (sel) {
      return invoke('agent:setModel', sel);
    },
    // MCP 服务器管理（偏好设置 → AI 助手）：改动写 DSH profile patch，重启对话生效
    mcpList: function () {
      return invoke('agent:mcpList').catch(function () {
        return { ok: false, servers: [] };
      });
    },
    mcpSet: function (servers) {
      return invoke('agent:mcpSet', servers);
    },
    mcpTest: function (server) {
      return invoke('agent:mcpTest', server);
    },
    zoteroToken: function () {
      return invoke('agent:zoteroToken').catch(function () {
        return { ok: false, token: null };
      });
    },
    // Word 导出（L2Word）：体检 + skill 部署状态
    wordDoctor: function () {
      return invoke('wordExport:doctor').catch(function () {
        return { ok: false, error: tr('channelUnavailable') };
      });
    },
    wordDeploySkill: function () {
      return invoke('wordExport:deploySkill').catch(function () {
        return { ok: false };
      });
    },
    wordSkillDeployed: function () {
      return invoke('wordExport:skillDeployed').catch(function () {
        return { ok: false, deployed: false };
      });
    },
    permissionGet: function () {
      return invoke('agent:permissionGet').catch(function () {
        return { ok: false, preset: 'workspace-write' };
      });
    },
    permissionSet: function (preset) {
      return invoke('agent:permissionSet', preset).catch(function () {
        return { ok: false };
      });
    },
    models: function () {
      // 形状必须与 AgentModelList 一致：{ ok: true, models: [...] }
      return Promise.resolve({ ok: true, models: [] });
    },
    run: function (id, prompt, system, agent) {
      return invoke('agent:run', { id: id, prompt: prompt, system: system, agent: agent });
    },
    cancel: function (id) {
      send('agent:cancel', [id]);
    }
  };

  // app 侧的 console.error / 未处理 rejection 也转到宿主日志：AGENT 桥失败只在这里露头
  try {
    var __ce = console.error.bind(console);
    var __cw = console.warn.bind(console);
    console.error = function () {
      try {
        dbg('console.error ' + Array.prototype.map.call(arguments, function (a) { return String((a && a.stack) || (a && a.message) || a); }).join(' ').slice(0, 1500));
      } catch (e) {}
      return __ce.apply(null, arguments);
    };
    console.warn = function () {
      try {
        dbg('console.warn ' + Array.prototype.map.call(arguments, function (a) { return String((a && a.message) || a); }).join(' ').slice(0, 800));
      } catch (e) {}
      return __cw.apply(null, arguments);
    };
    window.addEventListener('unhandledrejection', function (e) {
      try { dbg('unhandledrejection ' + String((e && e.reason && e.reason.message) || (e && e.reason) || '?')); } catch (err) {}
    });
  } catch (e) {
    /* ignore */
  }

  // ================= window.texpileSession：Orca 原生会话桥 =================
  // AGENT 面板由此直接说 Orca 的原生会话协议——会话就是 Orca 工作区里的原生会话（Orca 侧栏
  // 可见、可管理、可续聊），且免掉自起 ACP 子进程的冷启动。
  // 请求：POST /typwriter/api/orca-session/<endpoint>，JSON 信封 { ok, value, error }；
  // 事件流：GET /typwriter/api/orca-session/follow?sessionId=<id>（SSE，frame 事件）。
  window.texpileSession = (function () {
    var SESSION_API = '/typwriter/api/orca-session/';
    // 上限：没有它，一旦请求挂住，画布的「发送」就永远转圈，界面无法自解释。
    // prompt 例外给 45s：它要等 Orca 把整轮提示词排进会话。
    // revertTurn 同样给 45s：它要把这一轮改过的文件逐个写回磁盘。
    var TIMEOUT_MS = { prompt: 45000, revertTurn: 45000 };
    var DEFAULT_TIMEOUT_MS = 20000;

    function sessionCall(endpoint, body) {
      var limit = TIMEOUT_MS[endpoint] || DEFAULT_TIMEOUT_MS;
      var ctrl = typeof AbortController === 'function' ? new AbortController() : null;
      var timer = ctrl ? setTimeout(function () { ctrl.abort(); }, limit) : null;
      var t0 = Date.now();
      // 常规跟踪每条都要单独 POST；只在显式诊断时开启，失败始终上报。
      var trace = window.__TYPWRITER_SESSION_TRACE__ === true;
      if (trace) dbg('session ' + endpoint + ' ->');
      return fetch(SESSION_API + endpoint, {
        method: 'POST',
        credentials: 'same-origin',
        headers: jsonHeaders(),
        signal: ctrl ? ctrl.signal : undefined,
        body: JSON.stringify(body || {})
      })
        .then(function (r) {
          return r.text().then(function (t) { return { status: r.status, text: t }; });
        })
        .then(function (x) {
          var env;
          try { env = JSON.parse(x.text); } catch (e) {
            throw new Error(tr('sessionNonJson', { ep: endpoint, status: x.status }));
          }
          if (env && env.ok) {
            if (trace) dbg('session ' + endpoint + ' ok ' + (Date.now() - t0) + 'ms');
            return env.value;
          }
          var err = env && env.error;
          throw new Error(typeof err === 'string' ? err : String((err && err.message) || tr('sessionError', { ep: endpoint })));
        })
        .catch(function (e) {
          var msg = String((e && e.message) || e);
          if (e && e.name === 'AbortError') msg = tr('sessionTimeout', { sec: Math.round(limit / 1000), ep: endpoint });
          dbg('session ' + endpoint + ' FAIL ' + (Date.now() - t0) + 'ms ' + msg.slice(0, 300));
          throw new Error(msg);
        })
        .finally(function () { if (timer) clearTimeout(timer); });
    }

    /**
     * 事件流。连接打开（或首帧到达）时解析为 cancel()，之后用 cancel() 关流。
     * 流在关掉之前出错：调 handlers.onError，并同样解析为一个空的 cancel()——调用方的 await 不悬空、不 reject。
     */
    function follow(sessionId, handlers) {
      handlers = handlers || {};
      return new Promise(function (resolve) {
        var es;
        try {
          es = new EventSource(SESSION_API + 'follow?sessionId=' + encodeURIComponent(sessionId), {
            withCredentials: true
          });
        } catch (e) {
          var err = new Error(tr('sessionFollowConnectFail', { msg: String((e && e.message) || e) }));
          dbg('session follow FAIL ' + err.message.slice(0, 300));
          if (handlers.onError) handlers.onError(err);
          resolve(function () {});
          return;
        }
        var settled = false; // 已经把 cancel() 交给调用方
        var closed = false; // 干净收场：是我们自己关的
        var connectTimer = setTimeout(function () {
          fail(tr('sessionTimeout', { sec: DEFAULT_TIMEOUT_MS / 1000, ep: 'follow' }));
        }, DEFAULT_TIMEOUT_MS);
        function ready() {
          if (settled) return;
          clearTimeout(connectTimer);
          settled = true;
          if (window.__TYPWRITER_SESSION_TRACE__ === true) dbg('session follow open');
          resolve(cancel);
        }
        function cancel() {
          if (closed) return;
          clearTimeout(connectTimer);
          closed = true;
          es.close();
        }
        function fail(message) {
          if (closed) return;
          // 不留给浏览器自动重连：新流会从头重放 snapshot，面板里就是成倍的历史
          cancel();
          var err = new Error(message);
          dbg('session follow FAIL ' + message);
          if (!settled) {
            settled = true;
            resolve(function () {});
          }
          if (handlers.onError) handlers.onError(err);
        }
        es.addEventListener('open', ready);
        es.addEventListener('frame', function (ev) {
          if (closed) return;
          var frame;
          try { frame = JSON.parse(ev.data); } catch (e) {
            return;
          }
          ready();
          if (!handlers.onFrame) return;
          try {
            handlers.onFrame(frame);
          } catch (e) {
            console.error('[typwriter] session onFrame failed', e);
          }
        });
        es.onerror = function () {
          // readyState 2（CLOSED）= 连接被拒（会话不存在、宿主没起来），浏览器不会再重试
          fail(es.readyState === 2 ? tr('sessionFollowClosed') : tr('sessionFollowDisconnected'));
        };
      });
    }

    return {
      available: function () {
        return true;
      },
      // 会话生命周期：不传 sessionId 则由 Orca 新建
      create: function (opts) {
        return sessionCall('create', { cwd: opts && opts.cwd, sessionId: opts && opts.sessionId });
      },
      prompt: function (sessionId, text, requestId) {
        return sessionCall('prompt', {
          sessionId: sessionId,
          text: text,
          requestId: requestId || 'tw-req-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8)
        });
      },
      cancel: function (sessionId) {
        return sessionCall('cancel', { sessionId: sessionId });
      },
      list: function () {
        return sessionCall('list', {}).then(function (v) {
          return (v && v.items) || [];
        });
      },
      page: function (sessionId, maxMessages) {
        return sessionCall('page', { sessionId: sessionId, maxMessages: maxMessages || 200 });
      },
      // 胶囊与写作台共用同一次请求。显式刷新跳过已完成的缓存，仍合并在途请求。
      modelCatalog: function (opts) {
        if (canReuseCatalog(opts && opts.refresh)) return agentCatalog.promise;
        var askedAt = Date.now();
        var entry = { expiresAt: 0 };
        agentCatalog = entry;
        entry.promise = sessionCall('modelCatalog', {}).then(function (catalog) {
          // 切换代理后，旧请求仍交还原调用方，但不再更新新代理的缓存或界面。
          if (agentCatalog !== entry) return catalog;
          if (!catalog || catalog.ok === false) {
            catalogFailed(entry);
            return catalog;
          }
          rememberCatalog(catalog, askedAt);
          entry.expiresAt = Date.now() + CATALOG_TTL_MS;
          agentRetryAt = 0;
          return catalog;
        }).catch(function (err) {
          catalogFailed(entry);
          throw err;
        });
        return entry.promise;
      },
      selectModel: function (sessionId, selection) {
        // 记下这次选的代理：宿主随后广播的 orca:agent-changed 如果就是它，那是回声，不用再切一遍
        var picked = selection && selection.provider ? String(selection.provider) : '';
        if (picked) {
          if (picked !== agentProvider) invalidateAgentCatalog();
          lastSelectProvider = picked;
          lastSelectAt = Date.now();
        }
        return sessionCall('selectModel', Object.assign({ sessionId: sessionId }, selection || {})).then(function (result) {
          if (result && result.selected && result.selected.provider) {
            setActiveAgent(result.selected.provider, result.newAgent);
          }
          return result;
        });
      },
      // 最近一轮 AI 改了哪些文件；撤销；把这个会话在 Orca 侧栏里打开并取它的 Orca 会话 ID。
      // 宿主比界面旧时这三个通道不存在，sessionCall 抛出的 Error 由调用方兜住。
      turnDiff: function (sessionId) {
        return sessionCall('turnDiff', { sessionId: sessionId });
      },
      revertTurn: function (sessionId, turnId) {
        return sessionCall('revertTurn', { sessionId: sessionId, turnId: turnId });
      },
      openInOrca: function (sessionId) {
        return sessionCall('openInOrca', { sessionId: sessionId });
      },
      // 圈选修改：每次一个临时 Agent（论文文件夹的工作区里、按「AI 助手 › 圈选编辑」的模型启动），
      // 轮询它的状态；确认保留或回退后宿主把它的终端关掉，这个 Agent 就彻底没了。
      regionEdit: function (opts) {
        return sessionCall('regionEdit', { cwd: opts && opts.cwd, text: opts && opts.text });
      },
      regionEditStatus: function (editId) {
        return sessionCall('regionEditStatus', { editId: editId });
      },
      regionEditFinish: function (editId, keep) {
        return sessionCall('regionEditFinish', { editId: editId, keep: keep !== false });
      },
      regionEditOpen: function (editId) {
        return sessionCall('regionEditOpen', { editId: editId });
      },
      // 历史列表：重命名（已启动的对话在 Orca 里同步改名）、从列表移除（Orca 不能删对话，只是不再显示）
      renameSession: function (sessionId, title) {
        return sessionCall('renameSession', { sessionId: sessionId, title: title });
      },
      forgetSession: function (sessionId) {
        return sessionCall('forgetSession', { sessionId: sessionId });
      },
      follow: follow
    };
  })();

  // ================= 代理切换 / 本轮 Diff：AGENT 面板的外挂界面 =================
  // 写作台的面板标题读 window.__TYPWRITER_ACTIVE_AGENT_NAME__（代理的显示名），它只在这里写：
  // 模型目录解析、切换模型、宿主广播三条路都汇到 setActiveAgent。
  // 界面不改 Svelte 的节点：代理切换胶囊只是往 AGENT 面板的 header 里插一个自己的节点，其余都是 body 下的浮层；
  // 宿主没有对应通道时（turnDiff 等）这些入口自己收场，写作台本身不受影响。
  var agentGroups = []; // modelCatalog 的 groups：[{ id, name, models }]
  var CATALOG_TTL_MS = 30000;
  var agentCatalog = null; // { promise, expiresAt }，expiresAt 为 0 表示请求尚未完成
  var agentRetryAt = 0; // 上次拿目录失败后，这个时刻之前不再重试
  var agentProvider = ''; // 当前代理的 provider
  var agentName = ''; // 当前代理的显示名
  var lastSelectProvider = ''; // 最近一次 selectModel 选的代理：宿主随后的同名广播是回声，不必再切一遍
  var lastSelectAt = 0;
  var agentPill = null;
  var agentPillMode = ''; // 'header'：插在面板 header 里；'float'：认不出面板结构时浮在面板角上的兜底
  var agentPillFrame = 0;
  var agentPillPoll = null;
  var agentPillCollapsed = false;
  var AGENT_INPUT = 'textarea[aria-autocomplete="list"]';
  var agentInput = null;
  var agentWatch = null;
  var agentWatchRoot = null;
  var agentResizeObs = null;
  var agentResizeTarget = null;
  var turnDiff = null; // 最近一轮：{ sessionId, turnId, files: [...] }
  var diffBar = null;
  var diffModal = null;
  var diffModalRender = null;
  var reverting = false;
  var DIFF_LINE_CAP = 4000; // 一个文件最多画这么多行，再多的折成一行提示

  var UI_STYLE = [
    // ---- 代理切换胶囊：配色跟着写作台的主题走（它的 light-dark 变量 + 系统色兜底） ----
    '.twag{display:inline-flex;align-items:center;gap:4px;flex:0 0 auto;min-width:0;vertical-align:middle;',
    'font:12px/1.3 system-ui,-apple-system,"Segoe UI","Microsoft YaHei",sans-serif;color:var(--color-surface-950-50,CanvasText)}',
    '.twag-select{appearance:none;-webkit-appearance:none;box-sizing:border-box;height:26px;min-width:0;max-width:150px;margin:0;',
    'padding:0 20px 0 8px;border:1px solid var(--color-surface-300-700,ButtonBorder);border-radius:999px;',
    'background:var(--color-surface-50-950,Canvas) url("data:image/svg+xml,%3Csvg xmlns=%22http://www.w3.org/2000/svg%22 viewBox=%220 0 10 10%22%3E%3Cpath d=%22M2 3.5l3 3 3-3%22 fill=%22none%22 stroke=%22%23808888%22 stroke-width=%221.4%22 stroke-linecap=%22round%22 stroke-linejoin=%22round%22/%3E%3C/svg%3E") no-repeat right 6px center/10px;',
    'color:inherit;font:inherit;white-space:nowrap;text-overflow:ellipsis;cursor:pointer;outline:none}',
    '.twag-select:hover:not(:disabled){border-color:Highlight}',
    '.twag-select:focus-visible{box-shadow:0 0 0 2px Highlight}',
    '.twag-btn{box-sizing:border-box;flex:0 0 auto;display:inline-grid;place-items:center;width:26px;height:26px;margin:0;padding:0;',
    'border:1px solid var(--color-surface-300-700,ButtonBorder);border-radius:999px;background:var(--color-surface-50-950,Canvas);',
    'color:inherit;font:600 13px/1 system-ui,sans-serif;cursor:pointer;opacity:.8}',
    '.twag-btn:hover{opacity:1;background:color-mix(in srgb,CanvasText 9%,transparent)}',
    '.twag-btn:focus-visible{outline:2px solid Highlight;outline-offset:1px}',
    '.twag-toggle{display:none}',
    '.twag-float{position:fixed;z-index:2147483000;padding:3px;border-radius:999px;',
    'background:var(--color-surface-100-900,Canvas);border:1px solid var(--color-surface-300-700,ButtonBorder);',
    'box-shadow:0 4px 16px rgba(0,0,0,.18)}',
    '.twag-float .twag-toggle{display:inline-grid}',
    '.twag-compact .twag-select{width:28px;max-width:28px;padding:0;background-position:center;color:transparent}',
    '.twag-compact .twag-btn,.twag-noinfo .twag-info{display:none}',
    '.twag-float.twag-compact .twag-toggle{display:inline-grid}',
    // ---- 本轮 Diff 条 ----
    '.twdiff-bar{position:fixed;right:18px;bottom:44px;z-index:2147483000;display:flex;align-items:center;gap:8px;box-sizing:border-box;',
    'max-width:min(440px,calc(100vw - 36px));padding:8px 8px 8px 14px;border-radius:10px;',
    'border:1px solid var(--color-surface-300-700,ButtonBorder);background:var(--color-surface-50-950,Canvas);',
    'color:var(--color-surface-950-50,CanvasText);box-shadow:0 8px 28px rgba(0,0,0,.22);',
    'font:12px/1.4 system-ui,-apple-system,"Segoe UI","Microsoft YaHei",sans-serif}',
    '.twdiff-text{flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
    '.twdiff-btn{flex:0 0 auto;font:inherit;font-weight:600;padding:4px 10px;border-radius:7px;cursor:pointer;white-space:nowrap;',
    'border:1px solid var(--color-surface-300-700,ButtonBorder);background:var(--color-surface-100-900,ButtonFace);color:inherit}',
    '.twdiff-btn:hover:not(:disabled){filter:brightness(.96)}',
    '.twdiff-btn:disabled{opacity:.5;cursor:default}',
    '.twdiff-btn.danger{color:light-dark(#c2410c,#fb923c)}',
    '.twdiff-btn.danger:hover:not(:disabled){background:light-dark(rgba(194,65,12,.1),rgba(251,146,60,.14));filter:none}',
    '.twdiff-x{flex:0 0 auto;border:0;background:transparent;color:inherit;font:inherit;font-size:14px;line-height:1;',
    'padding:4px 6px;border-radius:6px;cursor:pointer;opacity:.6}',
    '.twdiff-x:hover{opacity:1;background:color-mix(in srgb,CanvasText 10%,transparent)}',
    // ---- Diff 弹窗 ----
    '.twdiff-backdrop{position:fixed;inset:0;z-index:2147483001;display:flex;align-items:center;justify-content:center;',
    'background:rgba(8,10,14,.5);font:13px/1.5 system-ui,-apple-system,"Segoe UI","Microsoft YaHei",sans-serif;',
    'color:var(--color-surface-950-50,CanvasText)}',
    '.twdiff-panel{display:flex;flex-direction:column;width:min(960px,calc(100vw - 48px));max-height:84vh;',
    'background:var(--color-surface-50-950,Canvas);border:1px solid var(--color-surface-300-700,ButtonBorder);border-radius:12px;',
    'box-shadow:0 24px 70px rgba(0,0,0,.45);overflow:hidden}',
    '.twdiff-head{display:flex;align-items:center;gap:8px;padding:12px 14px;border-bottom:1px solid var(--color-surface-300-700,ButtonBorder);flex:0 0 auto}',
    '.twdiff-title{flex:1 1 auto;min-width:0;font-weight:600;font-size:14px}',
    '.twdiff-head .twdiff-x{font-size:15px}',
    '.twdiff-body{flex:1 1 auto;min-height:0;overflow:auto;padding:6px 0 12px}',
    '.twdiff-note{padding:24px 16px;text-align:center;opacity:.65}',
    '.twdiff-file{margin:8px 14px 0;border:1px solid var(--color-surface-300-700,ButtonBorder);border-radius:8px;overflow:hidden}',
    '.twdiff-fhead{display:flex;align-items:center;gap:8px;padding:6px 10px;background:var(--color-surface-100-900,ButtonFace);',
    'font:12px/1.4 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace}',
    '.twdiff-status{flex:0 0 auto;min-width:18px;text-align:center;font-weight:700;border-radius:4px;padding:0 4px;',
    'background:color-mix(in srgb,Highlight 18%,transparent)}',
    '.twdiff-path{flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
    '.twdiff-stat{flex:0 0 auto;white-space:nowrap}',
    '.twdiff-fhead .twdiff-btn{padding:1px 8px;font-size:11px;font-weight:500}',
    '.tw-add{color:light-dark(#15803d,#4ade80);font-weight:600}',
    '.tw-del{color:light-dark(#b91c1c,#f87171);font-weight:600}',
    '.twdiff-pre{margin:0;max-height:46vh;overflow:auto;font:12px/1.55 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace}',
    '.tw-l{display:block;min-height:1.55em;padding:0 10px;white-space:pre}',
    '.tw-l.a{background:light-dark(rgba(21,128,61,.12),rgba(74,222,128,.14))}',
    '.tw-l.d{background:light-dark(rgba(185,28,28,.1),rgba(248,113,113,.13))}',
    '.tw-l.c{opacity:.85}',
    '.tw-l.h,.tw-l.m{opacity:.6}'
  ].join('');

  function ensureUiStyle() {
    if (document.getElementById('tw-ui-style')) return;
    var style = document.createElement('style');
    style.id = 'tw-ui-style';
    style.textContent = UI_STYLE;
    (document.head || document.documentElement).appendChild(style);
  }

  function infoIcon() {
    var ns = 'http://www.w3.org/2000/svg';
    var svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('viewBox', '0 0 16 16');
    svg.setAttribute('width', '13');
    svg.setAttribute('height', '13');
    svg.setAttribute('aria-hidden', 'true');
    var circle = document.createElementNS(ns, 'circle');
    circle.setAttribute('cx', '8');
    circle.setAttribute('cy', '8');
    circle.setAttribute('r', '6.2');
    var stem = document.createElementNS(ns, 'path');
    stem.setAttribute('d', 'M8 7.4v3.4M8 5.1v.1');
    [circle, stem].forEach(function (part) {
      part.setAttribute('fill', 'none');
      part.setAttribute('stroke', 'currentColor');
      part.setAttribute('stroke-width', '1.3');
      part.setAttribute('stroke-linecap', 'round');
      svg.appendChild(part);
    });
    return svg;
  }

  function currentChatId() {
    var ses = window.__TYPWRITER_AGENT_SESSION__;
    return ses && typeof ses.chat === 'string' && ses.chat ? ses.chat : null;
  }

  function agentNameOf(provider, hint) {
    if (hint) return String(hint);
    for (var i = 0; i < agentGroups.length; i++) {
      if (agentGroups[i] && agentGroups[i].id === provider) return agentGroups[i].name || provider;
    }
    return provider || 'Orca Agent';
  }

  /** 记住当前代理：写全局显示名（面板标题读它），面板里的胶囊跟着换 */
  function setActiveAgent(provider, hint, fromCatalog) {
    var next = provider ? String(provider) : agentProvider;
    if (!fromCatalog && (next !== agentProvider || (hint && String(hint) !== agentName))) invalidateAgentCatalog();
    agentProvider = next;
    agentName = agentNameOf(agentProvider, hint);
    window.__TYPWRITER_ACTIVE_AGENT_NAME__ = agentName;
    // 面板标题的派生值只在 ry.name 变化时重算，所以这里替写作台把名字推进去；写不进去就等下一次 state 事件
    var ses = window.__TYPWRITER_AGENT_SESSION__;
    if (ses && ses.agent === 'dsh' && ses.name !== agentName) {
      try {
        ses.name = agentName;
      } catch (e) {
        /* ignore */
      }
    }
    refreshAgentPill();
  }

  function canReuseCatalog(refresh) {
    return agentCatalog && (!agentCatalog.expiresAt || (!refresh && Date.now() < agentCatalog.expiresAt));
  }

  function invalidateAgentCatalog() {
    agentCatalog = null;
    agentRetryAt = 0;
  }

  function catalogFailed(entry) {
    if (entry !== agentCatalog) return;
    agentCatalog = null;
    agentRetryAt = Date.now() + 30000;
  }

  /** modelCatalog 的结果：分组留给下拉框；「当前代理」只在这次请求不比最近一次切换旧的时候才认 */
  function rememberCatalog(catalog, askedAt) {
    if (catalog && Array.isArray(catalog.groups) && catalog.groups.length) agentGroups = catalog.groups;
    else if (catalog && Array.isArray(catalog.agents)) agentGroups = catalog.agents;
    if (catalog && catalog.default && catalog.default.provider && askedAt >= lastSelectAt) {
      setActiveAgent(catalog.default.provider, null, true);
    } else refreshAgentPill();
  }

  /** 只有胶囊自动加载时才退避 30s，写作台主动重试不受限制。 */
  function loadAgentCatalog() {
    if (canReuseCatalog() || Date.now() < agentRetryAt || !window.texpileSession) return;
    window.texpileSession.modelCatalog().catch(function () {});
  }

  // 宿主没有这个通道 = 界面比宿主新：和 invoke 里一样，把原因和办法说清楚
  function sessionErrorText(x) {
    var msg = String((x && x.message) || x);
    if (/unknown session action|未实现的通道|revertTurn unavailable|openInOrca unavailable/i.test(msg)) return tr('hostNeedsRestart');
    return msg;
  }

  function copyText(text) {
    var modern =
      navigator.clipboard && navigator.clipboard.writeText
        ? navigator.clipboard.writeText(text)
        : Promise.reject(new Error('no clipboard api'));
    // 嵌入式浏览器里 Clipboard API 可能被拒：退到 execCommand
    return modern.catch(function () {
      return new Promise(function (resolve, reject) {
        var ta = document.createElement('textarea');
        ta.value = text;
        ta.setAttribute('readonly', '');
        ta.style.cssText = 'position:fixed;top:-1000px;opacity:0';
        document.body.appendChild(ta);
        ta.select();
        var ok = false;
        try {
          ok = document.execCommand('copy');
        } catch (e) {
          ok = false;
        }
        ta.remove();
        if (ok) resolve();
        else reject(new Error('copy failed'));
      });
    });
  }

  /** 「查看 Orca 会话 ID」：把这个会话在 Orca 侧栏里打开，ID 复制到剪贴板并提示出来 */
  function showOrcaSession() {
    var chat = currentChatId();
    var call = chat ? window.texpileSession.openInOrca(chat) : Promise.resolve(null);
    call.then(
      function (res) {
        var id = res && res.ok !== false ? res.orcaSessionId || res.sessionId || null : null;
        if (res && res.ok === false && res.error) {
          showToast(sessionErrorText(res.error), 6000);
          return;
        }
        if (!id) {
          showToast(tr('noOrcaSessionYet'), 5000);
          return;
        }
        copyText(String(id)).then(
          function () {
            showToast(tr('copiedOrcaId', { id: id }), 7000);
          },
          function () {
            // 复制不了就直接把 ID 摆出来
            showToast(tr('openInOrcaBtn') + ': ' + id, 7000);
          }
        );
      },
      function (err) {
        showToast(sessionErrorText(err), 6000);
      }
    );
  }

  /** 切代理。先交给写作台（Svelte 状态、历史、新会话都由它收尾）；它没接住再直接走会话桥 */
  function switchAgent(provider) {
    if (!provider || !window.texpileSession) return;
    var ev = null;
    try {
      ev = new CustomEvent('typwriter:external-select-agent', { detail: { provider: provider } });
      window.dispatchEvent(ev);
    } catch (e) {
      /* 写作台没接住就走下面的直连 */
    }
    if (ev && ev.__twHandled) return;
    // model 给 null = 用新代理自己的默认模型；思考强度不动（undefined）
    window.texpileSession
      .selectModel(currentChatId(), { provider: provider, model: null, reasoningEffort: undefined })
      .then(function (result) {
        window.dispatchEvent(new CustomEvent('typwriter:agent-selected', { detail: result || {} }));
        var ses = window.__TYPWRITER_AGENT_SESSION__;
        if (result && result.switchedAgentOnLiveSession && result.nextSessionId && ses && typeof ses.openChat === 'function') {
          return ses.openChat(result.nextSessionId);
        }
        return undefined;
      })
      .catch(function (e) {
        showToast(sessionErrorText(e), 5000);
      })
      .then(function () {
        refreshAgentPill();
      });
  }

  function buildAgentPill() {
    ensureUiStyle();
    var pill = pickEl('div', 'twag');
    pill.setAttribute('data-typwriter-agent-pill', '');
    var select = document.createElement('select');
    select.className = 'twag-select';
    select.addEventListener('change', function () {
      var picked = select.value;
      // 结果回来之前先回到当前值：没切成就不会停在哪一项上
      refreshAgentPill();
      switchAgent(picked);
    });
    var info = pickEl('button', 'twag-btn twag-info');
    info.type = 'button';
    info.appendChild(infoIcon());
    info.addEventListener('click', showOrcaSession);
    var toggle = pickEl('button', 'twag-btn twag-toggle', '–');
    toggle.type = 'button';
    toggle.addEventListener('click', function () {
      agentPillCollapsed = !agentPillCollapsed;
      toggle.textContent = agentPillCollapsed ? '+' : '–';
      refreshAgentPill();
    });
    pill.appendChild(select);
    pill.appendChild(info);
    pill.appendChild(toggle);
    return pill;
  }

  /** 下拉框的选项和当前项。选项只在名单变了的时候重建（原生菜单开着的时候重建会把它关掉） */
  function refreshAgentPill() {
    var pill = agentPill;
    if (!pill) return;
    var select = pill.firstChild;
    var list = [];
    var known = false;
    var sig = '';
    var i;
    for (i = 0; i < agentGroups.length; i++) {
      var g = agentGroups[i];
      if (!g || !g.id) continue;
      list.push({ id: String(g.id), name: String(g.name || g.id) });
      if (String(g.id) === agentProvider) known = true;
    }
    // 当前代理还不在目录里（目录没到，或它不在已安装列表）：放一个不可选的占位，下拉框不至于空着
    if (!known && (agentProvider || agentName)) {
      list.unshift({ id: agentProvider || '__current', name: agentName || tr('agentQuickSwitchLabel'), placeholder: true });
    }
    for (i = 0; i < list.length; i++) sig += list[i].id + '=' + list[i].name + ';';
    if (select.__twSig !== sig) {
      select.textContent = '';
      for (i = 0; i < list.length; i++) {
        var option = document.createElement('option');
        option.value = list[i].id;
        option.textContent = list[i].name;
        if (list[i].placeholder) option.disabled = true;
        select.appendChild(option);
      }
      select.__twSig = sig;
    }
    select.value = known ? agentProvider : agentProvider || '__current';
    var switchable = 0;
    for (i = 0; i < list.length; i++) {
      if (!list[i].placeholder) switchable++;
    }
    // 只有一个代理时没什么可切的：下拉框收起来，只留「会话信息」
    pill.__twSelectable = switchable > 1;
    select.hidden = !pill.__twSelectable;
    select.title = tr('agentQuickSwitchLabel');
    select.setAttribute('aria-label', tr('agentQuickSwitchLabel'));
    var info = pill.children[1];
    info.title = tr('openInOrcaBtn');
    info.setAttribute('aria-label', tr('openInOrcaBtn'));
    pill.children[2].title = tr('agentQuickSwitchLabel');
    pill.children[2].setAttribute('aria-label', tr('agentQuickSwitchLabel'));
    placeAgentPill();
  }

  /** 插入胶囊前就算好宽度：给标题留 84px，按插入后的子节点数算间距。 */
  function measureAgentSpace(header) {
    var kids = header.children;
    var fixed = 0;
    var gaps = kids.length;
    for (var i = 0; i < kids.length; i++) {
      var k = kids[i];
      // 第一个子节点是图标，按钮各占一块；标题块是 flex-1，不算固定宽度。
      if (k === agentPill) gaps--;
      else if (i === 0 || k.tagName === 'BUTTON') fixed += k.getBoundingClientRect().width;
    }
    var cs = getComputedStyle(header);
    return header.clientWidth -
      (parseFloat(cs.paddingLeft) || 0) -
      (parseFloat(cs.paddingRight) || 0) -
      fixed -
      (parseFloat(cs.columnGap) || 8) * gaps -
      84;
  }

  /** 只用最近一次测量值，更新选项、语言或折叠状态后不用再读布局。 */
  function placeAgentPill() {
    var pill = agentPill;
    if (!pill) return;
    var select = pill.firstChild;
    var compact = false;
    var showInfo = true;
    if (agentPillMode === 'float') {
      compact = agentPillCollapsed;
      showInfo = !compact;
      select.style.maxWidth = '';
    } else {
      var avail = pill.__twAvailable;
      if (!pill.__twSelectable) {
        // 只剩信息按钮
        compact = avail < 30;
        select.style.maxWidth = '';
      } else if (avail < 32) {
        compact = true;
        showInfo = false;
        select.style.maxWidth = '28px';
      } else if (avail < 96) {
        showInfo = false;
        select.style.maxWidth = Math.min(150, avail) + 'px';
      } else {
        select.style.maxWidth = Math.min(150, avail - 30) + 'px';
      }
    }
    pill.classList.toggle('twag-compact', compact);
    pill.classList.toggle('twag-noinfo', !showInfo && !compact);
    // 浮着的胶囊收起来之后还剩展开按钮；header 里的既没下拉框又放不下信息按钮就整块不占位
    pill.style.display = pill.__twSelectable || showInfo || agentPillMode === 'float' ? '' : 'none';
  }

  function unwatchHeaderSize() {
    if (agentResizeTarget && agentResizeObs) agentResizeObs.unobserve(agentResizeTarget);
    agentResizeTarget = null;
  }

  /** 面板被拖宽/拖窄时 header 的子节点不变、没有 DOM 变更可听，只能盯它的尺寸 */
  function watchHeaderSize(header) {
    if (typeof ResizeObserver !== 'function') return;
    if (!agentResizeObs) agentResizeObs = new ResizeObserver(scheduleAgentPillSync);
    if (agentResizeTarget !== header) {
      unwatchHeaderSize();
      agentResizeTarget = header;
      agentResizeObs.observe(header);
    }
  }

  // 面板未挂载时只检查新插入的节点（包括整棵插入的面板）和输入框属性。
  function addsAgentInput(record) {
    if (record.type === 'attributes') return record.target.matches(AGENT_INPUT);
    for (var i = 0; i < record.addedNodes.length; i++) {
      var node = record.addedNodes[i];
      if (node.nodeType !== 1) continue;
      if (node.matches(AGENT_INPUT) || (node.firstElementChild && node.querySelector(AGENT_INPUT))) return true;
    }
    return false;
  }

  function agentMutations(records) {
    if (!agentWatchRoot) return;
    if (!agentInput) {
      if (records.some(addsAgentInput)) scheduleAgentPillSync();
      return;
    }
    if (!agentInput.isConnected || !agentWatchRoot.isConnected) {
      agentWatchRoot = null;
      scheduleAgentPillSync();
      return;
    }
    for (var i = 0; i < records.length; i++) {
      var r = records[i];
      if (!agentWatchRoot.contains(r.target)) {
        // 祖先整体移位时输入框可能仍然连接着，下一帧重新绑定祖先链。
        for (var j = 0; j < r.removedNodes.length; j++) {
          if (r.removedNodes[j].contains(agentWatchRoot)) {
            agentWatchRoot = null;
            scheduleAgentPillSync();
            return;
          }
        }
        continue;
      }
      // 忽略胶囊自身插入和重建选项引发的变更。
      if (agentPill && agentPill.contains(r.target)) continue;
      if (r.addedNodes.length === 1 && r.addedNodes[0] === agentPill && !r.removedNodes.length) continue;
      scheduleAgentPillSync();
      return;
    }
  }

  function observeAgentRoot(root) {
    if (!agentWatch || root === agentWatchRoot) return;
    agentWatch.disconnect();
    agentWatchRoot = root;
    agentWatch.observe(root, { childList: true, subtree: true, attributeFilter: ['aria-autocomplete'] });
    // 只浅听各级祖先是否移除了面板，文件树、编辑器等兄弟子树不在监听范围内。
    for (var parent = root.parentElement; parent; parent = parent.parentElement) {
      agentWatch.observe(parent, { childList: true });
    }
  }

  /** 先读完 header、浮动胶囊和 Diff 条的布局，再统一更新 DOM。 */
  function syncAgentPill() {
    try {
      if (!agentInput || !agentInput.isConnected || !agentInput.matches(AGENT_INPUT)) {
        agentInput = document.querySelector(AGENT_INPUT);
      }
      var ta = agentInput;
      var aside = ta && ta.closest ? ta.closest('aside') : null;
      observeAgentRoot(aside || ta || document.documentElement);
      var header = null;
      if (aside) {
        header = agentResizeTarget && agentResizeTarget.isConnected && agentResizeTarget.parentNode === aside
          ? agentResizeTarget
          : aside.querySelector(':scope > header') || aside.querySelector('header');
      }
      var available = header ? measureAgentSpace(header) : 0;
      var rect = aside && (!header || (diffBar && diffBar.isConnected)) ? aside.getBoundingClientRect() : null;
      var box = ta && !header ? rect || ta.getBoundingClientRect() : null;
      var viewportWidth = rect || box ? window.innerWidth : 0;

      dockDiffBar(rect, viewportWidth);
      var pill = agentPill;
      var alive = Boolean(pill && pill.isConnected);
      if (!ta || !alive) {
        // 面板可能原样挂回去，连同已脱离文档的旧胶囊也要清掉。
        if (pill) pill.remove();
        agentPill = null;
        agentPillMode = '';
        unwatchHeaderSize();
        if (!ta) return;
        agentPill = pill = buildAgentPill();
      }
      if (header) {
        pill.__twAvailable = available;
        if (pill.parentNode !== header) {
          // 插在关闭按钮前：Svelte 只往自己的锚点前插节点，而那些锚点都在关闭按钮之前，撞不上
          var buttons = header.querySelectorAll(':scope > button');
          header.insertBefore(pill, buttons.length ? buttons[buttons.length - 1] : null);
        }
        if (agentPillMode !== 'header') {
          agentPillMode = 'header';
          pill.classList.remove('twag-float');
          pill.style.top = '';
          pill.style.right = '';
        }
        watchHeaderSize(header);
      } else {
        // 兜底：认不出面板结构（没有 aside > header），就在面板右上角浮一个，可以收成一个图标
        if (agentPillMode !== 'float') {
          agentPillMode = 'float';
          pill.classList.add('twag-float');
          unwatchHeaderSize();
        }
        if (pill.parentNode !== document.body) document.body.appendChild(pill);
        pill.style.top = Math.max(8, box.top + 8) + 'px';
        pill.style.right = Math.max(8, viewportWidth - box.right + 12) + 'px';
      }
      refreshAgentPill();
      // 已挂载的菜单不因拖动面板或流式输出定期重拉。重新挂载或目录失效时再检查缓存。
      if (!alive || !agentCatalog) loadAgentCatalog();
    } catch (e) {
      /* 界面画不出来不影响切换本身 */
    }
  }

  function scheduleAgentPillSync() {
    if (agentPillFrame || (!agentWatch && agentPillPoll === null)) return;
    // 合并到下一帧：聊天流式输出时 DOM 每帧都在变，不能每变一次就量一遍
    function run() {
      agentPillFrame = 0;
      syncAgentPill();
    }
    agentPillFrame = window.requestAnimationFrame ? window.requestAnimationFrame(run) : setTimeout(run, 50);
  }

  function watchAgentPanel() {
    if (agentWatch || agentPillPoll !== null) return;
    if (typeof MutationObserver === 'function') agentWatch = new MutationObserver(agentMutations);
    else agentPillPoll = setInterval(syncAgentPill, 1500); // 没有 MutationObserver 就退到轮询
    window.addEventListener('resize', scheduleAgentPillSync);
    syncAgentPill();
  }

  window.addEventListener('pagehide', function () {
    if (agentWatch) agentWatch.disconnect();
    agentWatch = null;
    agentWatchRoot = null;
    agentInput = null;
    if (agentPillPoll !== null) clearInterval(agentPillPoll);
    agentPillPoll = null;
    if (agentPillFrame) {
      if (window.cancelAnimationFrame) window.cancelAnimationFrame(agentPillFrame);
      else clearTimeout(agentPillFrame);
      agentPillFrame = 0;
    }
    unwatchHeaderSize();
    window.removeEventListener('resize', scheduleAgentPillSync);
  });
  window.addEventListener('pageshow', watchAgentPanel);

  // ---- 本轮 Diff ----
  /** 宿主的 diff 可能直接给，也可能包在 { diff } 里（turnDiff 接口的信封）；统一成 { sessionId, turnId, files } */
  function normalizeTurnDiff(x) {
    var d = x && typeof x === 'object' ? (Array.isArray(x.files) ? x : x.diff) : null;
    if (!d || typeof d !== 'object' || !Array.isArray(d.files) || !d.files.length) return null;
    return d;
  }

  function firstNum(f, a, b, c) {
    for (var i = 1; i < arguments.length; i++) {
      var v = f[arguments[i]];
      if (typeof v === 'number' && isFinite(v)) return v;
    }
    return 0;
  }

  function fileLabel(f) {
    return String((f && (f.relPath || f.path || f.file || f.name)) || '?');
  }

  function statusLetter(s) {
    s = String(s || '').toLowerCase();
    if (/^(m|modif|chang|updat|edit)/.test(s)) return 'M';
    if (/^(a|add|new|creat)/.test(s)) return 'A';
    if (/^(d|del|remov)/.test(s)) return 'D';
    if (/^(r|renam|mov|cop)/.test(s)) return 'R';
    return '·';
  }

  function classifyLine(line) {
    var c = line.charAt(0);
    if (c === '@') return 'h';
    if (c === '+') return line.indexOf('+++') === 0 ? 'm' : 'a';
    if (c === '-') return line.indexOf('---') === 0 ? 'm' : 'd';
    if (line.indexOf('diff ') === 0 || line.indexOf('index ') === 0 || c === '\\') return 'm';
    return 'c';
  }

  /** 结果是 [类型, 文本]：a 加、d 删、h 块头、m 文件头之类的元信息、c 上下文 */
  function linesFromText(text) {
    var out = [];
    var parts = String(text).split(/\r?\n/);
    for (var i = 0; i < parts.length; i++) {
      var line = parts[i];
      if (!line && i === parts.length - 1) continue; // 结尾换行切出来的空行
      var kind = classifyLine(line);
      out.push([kind, kind === 'a' || kind === 'd' ? line.slice(1) : line]);
    }
    return out;
  }

  /** 行数组：带 +/- 前缀的字符串，或 { type: add|del|context, text } 一类的对象（键名认得宽松些） */
  function linesFromObjects(list, out) {
    for (var i = 0; i < list.length; i++) {
      var o = list[i];
      if (typeof o === 'string') {
        var k = classifyLine(o);
        out.push([k, k === 'a' || k === 'd' ? o.slice(1) : o]);
        continue;
      }
      if (!o || typeof o !== 'object') continue;
      if (o.header) out.push(['h', String(o.header)]);
      if (Array.isArray(o.lines) || Array.isArray(o.changes)) {
        linesFromObjects(o.lines || o.changes, out);
        continue;
      }
      var raw = o.text != null ? o.text : o.line != null ? o.line : o.content != null ? o.content : o.value;
      if (raw == null) continue;
      var text = String(raw);
      var kind = String(o.type || o.kind || o.op || o.change || '').toLowerCase();
      var k2 = /^(add|insert|\+)/.test(kind) ? 'a' : /^(del|remov|-)/.test(kind) ? 'd' : /^hunk/.test(kind) ? 'h' : '';
      if (!k2) k2 = classifyLine(text);
      out.push([k2, (k2 === 'a' || k2 === 'd') && /^[+-]/.test(text) ? text.slice(1) : text]);
    }
    return out;
  }

  function linesAll(text, kind) {
    var parts = String(text).split('\n');
    var out = [];
    for (var i = 0; i < parts.length; i++) out.push([kind, parts[i]]);
    return out;
  }

  function lcsLines(a, b, head, endA, endB) {
    var n = endA - head;
    var m = endB - head;
    var w = m + 1;
    var table = new Uint16Array((n + 1) * w);
    for (var i = n - 1; i >= 0; i--) {
      for (var j = m - 1; j >= 0; j--) {
        table[i * w + j] =
          a[head + i] === b[head + j]
            ? table[(i + 1) * w + j + 1] + 1
            : Math.max(table[(i + 1) * w + j], table[i * w + j + 1]);
      }
    }
    var out = [];
    var x = 0;
    var y = 0;
    while (x < n && y < m) {
      if (a[head + x] === b[head + y]) {
        out.push(['c', a[head + x]]);
        x++;
        y++;
      } else if (table[(x + 1) * w + y] >= table[x * w + y + 1]) {
        out.push(['d', a[head + x]]);
        x++;
      } else {
        out.push(['a', b[head + y]]);
        y++;
      }
    }
    while (x < n) {
      out.push(['d', a[head + x]]);
      x++;
    }
    while (y < m) {
      out.push(['a', b[head + y]]);
      y++;
    }
    return out;
  }

  /** 只有前后全文时的逐行对比：掐掉公共的头尾，中间做 LCS；中间太大就不对齐，整段删 + 整段加 */
  function diffTexts(before, after) {
    var a = before.split('\n');
    var b = after.split('\n');
    var head = 0;
    var endA = a.length;
    var endB = b.length;
    while (head < endA && head < endB && a[head] === b[head]) head++;
    while (endA > head && endB > head && a[endA - 1] === b[endB - 1]) {
      endA--;
      endB--;
    }
    var out = [];
    var i;
    for (i = 0; i < head; i++) out.push(['c', a[i]]);
    if ((endA - head) * (endB - head) > 1500000) {
      for (i = head; i < endA; i++) out.push(['d', a[i]]);
      for (i = head; i < endB; i++) out.push(['a', b[i]]);
    } else {
      out = out.concat(lcsLines(a, b, head, endA, endB));
    }
    for (i = 0; i < a.length - endA; i++) out.push(['c', a[endA + i]]);
    return out;
  }

  /** 文件的逐行内容：unified diff 字符串 / 行数组 / 前后全文，哪种给了就用哪种 */
  function diffSourceOf(f) {
    return f.diffPreview != null ? f.diffPreview : f.diff != null ? f.diff : f.patch != null ? f.patch : f.unifiedDiff != null ? f.unifiedDiff : f.hunks != null ? f.hunks : f.lines;
  }

  /** 有没有可画的逐行内容（只看字段在不在，不真去算 diff） */
  function hasLineSource(f) {
    var raw = diffSourceOf(f);
    if (typeof raw === 'string') return raw.length > 0;
    if (raw && typeof raw === 'object') return true;
    return typeof f.before === 'string' || typeof f.after === 'string' || typeof f.oldText === 'string' || typeof f.newText === 'string';
  }

  function linesOfFile(f) {
    var raw = diffSourceOf(f);
    if (typeof raw === 'string') return raw ? linesFromText(raw) : [];
    if (raw && typeof raw === 'object') {
      return linesFromObjects(Array.isArray(raw) ? raw : Array.isArray(raw.lines) ? raw.lines : Array.isArray(raw.hunks) ? raw.hunks : [], []);
    }
    var before = f.before != null ? f.before : f.oldText != null ? f.oldText : f.old;
    var after = f.after != null ? f.after : f.newText != null ? f.newText : f.new;
    if (typeof after === 'string') return typeof before === 'string' ? diffTexts(before, after) : linesAll(after, 'a');
    if (typeof before === 'string') return linesAll(before, 'd');
    return [];
  }

  function diffPre(lines) {
    var pre = pickEl('pre', 'twdiff-pre');
    var n = Math.min(lines.length, DIFF_LINE_CAP);
    for (var i = 0; i < n; i++) {
      var k = lines[i][0];
      var prefix = k === 'a' ? '+ ' : k === 'd' ? '- ' : '';
      pre.appendChild(pickEl('span', 'tw-l ' + k, prefix + lines[i][1]));
    }
    if (lines.length > n) pre.appendChild(pickEl('span', 'tw-l m', '… +' + (lines.length - n)));
    return pre;
  }

  // ---- 在 Orca 原生 Diff 标签页里看改动 ----
  function canOpenOrcaDiff() {
    return !!(window.texpileNative && typeof window.texpileNative.openOrcaDiff === 'function');
  }

  /** 不带路径：工作树里 git 改动过的全部文件；带绝对路径：只看这一个。失败（不是 git 仓库、宿主太旧）就提示一句 */
  function openInOrcaDiff(filePath) {
    if (!canOpenOrcaDiff()) return;
    Promise.resolve()
      .then(function () {
        return window.texpileNative.openOrcaDiff(filePath || null);
      })
      .then(function (res) {
        if (res && res.ok === false) throw new Error(res.error || tr('requestFailed'));
      })
      .catch(function (e) {
        showToast(tr('orcaDiffFailed', { err: sessionErrorText(e) }), 7000);
      });
  }

  /** 本轮 diff 里的文件路径相对会话目录（diff.cwd）；拼成宿主能校验的绝对路径，拼不出来就是 null */
  function turnFileAbsPath(d, f) {
    var cwd = d && typeof d.cwd === 'string' ? d.cwd : '';
    var rel = f && typeof f.path === 'string' ? f.path : '';
    if (!rel) return null;
    if (/^([a-zA-Z]:[\\/]|[\\/])/.test(rel)) return rel; // 已经是绝对路径
    if (!cwd) return null;
    var sep = cwd.indexOf('\\') >= 0 ? '\\' : '/';
    return cwd.replace(/[\\/]+$/, '') + sep + rel.replace(/^[\\/]+/, '').replace(/[\\/]/g, sep);
  }

  function orcaDiffButton(cls, title, filePath) {
    var btn = pickEl('button', cls, tr('orcaDiffBtn'));
    btn.type = 'button';
    btn.title = title;
    btn.setAttribute('aria-label', title);
    btn.addEventListener('click', function () {
      openInOrcaDiff(filePath);
    });
    return btn;
  }

  function diffFileSection(f, d) {
    var box = pickEl('div', 'twdiff-file');
    var head = pickEl('div', 'twdiff-fhead');
    var badge = pickEl('span', 'twdiff-status', statusLetter(f.status));
    badge.title = String(f.status || '');
    var path = pickEl('span', 'twdiff-path', fileLabel(f));
    path.title = fileLabel(f);
    var stat = pickEl('span', 'twdiff-stat');
    stat.appendChild(pickEl('span', 'tw-add', '+' + firstNum(f, 'addedLines', 'added', 'additions', 'insertions', 'plus')));
    stat.appendChild(document.createTextNode(' '));
    stat.appendChild(pickEl('span', 'tw-del', '-' + firstNum(f, 'removedLines', 'removed', 'deletions', 'linesRemoved', 'minus')));
    head.appendChild(badge);
    head.appendChild(path);
    head.appendChild(stat);
    var abs = canOpenOrcaDiff() ? turnFileAbsPath(d, f) : null;
    if (abs) head.appendChild(orcaDiffButton('twdiff-btn', tr('orcaDiffFileTitle'), abs));
    box.appendChild(head);
    var lines = linesOfFile(f);
    if (lines.length) box.appendChild(diffPre(lines));
    return box;
  }

  function ensureDiffBar() {
    if (diffBar && diffBar.isConnected) return diffBar;
    ensureUiStyle();
    var bar = pickEl('div', 'twdiff-bar');
    bar.id = 'typwriter-turn-diff-bar';
    bar.setAttribute('role', 'status');
    bar.appendChild(pickEl('span', 'twdiff-text'));
    var view = pickEl('button', 'twdiff-btn', tr('viewDiff'));
    view.type = 'button';
    view.addEventListener('click', openDiffModal);
    var revert = pickEl('button', 'twdiff-btn danger', tr('revertTurn'));
    revert.type = 'button';
    revert.addEventListener('click', revertCurrentTurn);
    var close = pickEl('button', 'twdiff-x', '✕');
    close.type = 'button';
    close.title = tr('closeBtn');
    close.setAttribute('aria-label', tr('closeBtn'));
    close.addEventListener('click', dismissTurnDiff);
    bar.appendChild(view);
    // 本轮改动在 Orca 自己的 Diff 标签页里看（工作树里 git 改动过的全部文件）
    if (canOpenOrcaDiff()) bar.appendChild(orcaDiffButton('twdiff-btn', tr('orcaDiffTitle'), null));
    bar.appendChild(revert);
    bar.appendChild(close);
    bar.__twRevert = revert;
    document.body.appendChild(bar);
    diffBar = bar;
    return bar;
  }

  /** AGENT 面板开着时，条子停到面板左边的编辑区右下角——别盖住输入框和发送按钮 */
  function dockDiffBar(rect, viewportWidth) {
    var bar = diffBar;
    if (!bar || !bar.isConnected) return;
    if (rect && rect.width > 0 && rect.left > 360) {
      bar.style.right = Math.max(18, viewportWidth - rect.left + 12) + 'px';
      bar.style.maxWidth = Math.min(440, rect.left - 30) + 'px';
    } else {
      bar.style.right = '';
      bar.style.maxWidth = '';
    }
  }

  function renderTurnDiffBar() {
    var d = turnDiff;
    if (!d || !document.body) return;
    var added = 0;
    var removed = 0;
    for (var i = 0; i < d.files.length; i++) {
      added += firstNum(d.files[i], 'addedLines', 'added', 'additions', 'insertions', 'plus');
      removed += firstNum(d.files[i], 'removedLines', 'removed', 'deletions', 'linesRemoved', 'minus');
    }
    var bar = ensureDiffBar();
    var text = tr('turnDiffSummary', { files: d.files.length, added: added, removed: removed });
    bar.firstChild.textContent = text;
    bar.firstChild.title = text;
    var btn = bar.__twRevert;
    if (btn) {
      btn.disabled = reverting;
      btn.textContent = tr('revertTurn');
    }
    scheduleAgentPillSync();
  }

  function dismissTurnDiff() {
    turnDiff = null;
    closeDiffModal();
    if (diffBar) {
      diffBar.remove();
      diffBar = null;
    }
  }

  /** 撤销最近一轮。事件里没带 turnId 时现取一次 turnDiff（也把逐行内容补全） */
  function revertCurrentTurn() {
    var d = turnDiff;
    if (!d || reverting || !window.texpileSession) return;
    reverting = true;
    var btn = diffBar && diffBar.__twRevert;
    if (btn) btn.disabled = true;
    var sessionId = d.sessionId || currentChatId();
    Promise.resolve()
      .then(function () {
        if (!sessionId) throw new Error('no session');
        if (d.turnId) return d.turnId;
        return window.texpileSession.turnDiff(sessionId).then(function (value) {
          var fresh = normalizeTurnDiff(value);
          if (!fresh) return null;
          if (fresh.sessionId) sessionId = fresh.sessionId;
          turnDiff = fresh;
          renderTurnDiffBar();
          return fresh.turnId || null;
        });
      })
      .then(function (turnId) {
        return window.texpileSession.revertTurn(sessionId, turnId || null);
      })
      .then(function (res) {
        if (res && res.ok === false) throw new Error(sessionErrorText(res.error));
        var restored = res && Array.isArray(res.restored) ? res.restored.length : d.files.length;
        dismissTurnDiff();
        showToast(tr('revertedToast', { files: restored }), 5000);
      })
      .catch(function (e) {
        showToast(tr('revertFailed', { err: sessionErrorText(e) }), 7000);
      })
      .then(function () {
        reverting = false;
        if (btn && btn.isConnected) {
          btn.disabled = false;
          btn.textContent = tr('revertTurn');
        }
      });
  }

  function closeDiffModal() {
    var overlay = diffModal;
    diffModal = null;
    diffModalRender = null;
    if (!overlay) return;
    document.removeEventListener('keydown', overlay.__twKey, true);
    overlay.remove();
    var back = overlay.__twBack;
    if (back && typeof back.focus === 'function') back.focus();
  }

  function openDiffModal() {
    var d = turnDiff;
    if (!d || !document.body) return;
    ensureUiStyle();
    closeDiffModal();
    var overlay = pickEl('div', 'twdiff-backdrop');
    overlay.id = 'typwriter-diff-modal';
    var panel = pickEl('div', 'twdiff-panel');
    panel.setAttribute('role', 'dialog');
    panel.setAttribute('aria-modal', 'true');
    panel.setAttribute('aria-label', tr('diffModalTitle'));
    var head = pickEl('div', 'twdiff-head');
    head.appendChild(pickEl('span', 'twdiff-title', tr('diffModalTitle')));
    if (canOpenOrcaDiff()) head.appendChild(orcaDiffButton('twdiff-btn', tr('orcaDiffTitle'), null));
    var close = pickEl('button', 'twdiff-x', '✕');
    close.type = 'button';
    close.title = tr('closeBtn');
    close.setAttribute('aria-label', tr('closeBtn'));
    close.addEventListener('click', closeDiffModal);
    head.appendChild(close);
    var body = pickEl('div', 'twdiff-body');
    panel.appendChild(head);
    panel.appendChild(body);
    overlay.appendChild(panel);
    overlay.__twKey = function (e) {
      if (e.key !== 'Escape') return;
      e.preventDefault();
      e.stopPropagation();
      closeDiffModal();
    };
    overlay.addEventListener('mousedown', function (e) {
      if (e.target === overlay) closeDiffModal();
    });
    document.addEventListener('keydown', overlay.__twKey, true);
    overlay.__twBack = document.activeElement;
    diffModalRender = function (detail) {
      body.textContent = '';
      for (var i = 0; i < detail.files.length; i++) body.appendChild(diffFileSection(detail.files[i], detail));
    };
    diffModal = overlay;
    diffModalRender(d);
    document.body.appendChild(overlay);
    close.focus();
    // 事件里只带了统计、没带逐行内容：打开时现取一次完整的
    var hasLines = false;
    for (var i = 0; i < d.files.length; i++) {
      if (hasLineSource(d.files[i])) {
        hasLines = true;
        break;
      }
    }
    if (!hasLines && d.sessionId) {
      body.appendChild(pickEl('div', 'twdiff-note', tr('loading')));
      window.texpileSession.turnDiff(d.sessionId).then(
        function (value) {
          var full = normalizeTurnDiff(value);
          if (!diffModalRender || !full) return;
          if (turnDiff && turnDiff.sessionId === full.sessionId) turnDiff = full;
          diffModalRender(full);
        },
        function () {
          /* 取不到就只看统计 */
          if (diffModalRender) diffModalRender(turnDiff || d);
        }
      );
    }
  }

  // ---- 接线 ----
  /** 「模型名 · 思考强度」：名字取 modelCatalog 里的显示名，没选模型就是「默认模型」 */
  function modelLabel(sel) {
    if (!sel || !sel.model || sel.model === 'default') return tr('agentDefaultModel');
    var name = String(sel.model);
    for (var i = 0; i < agentGroups.length; i++) {
      var g = agentGroups[i];
      if (!g || g.id !== sel.provider || !Array.isArray(g.models)) continue;
      for (var j = 0; j < g.models.length; j++) {
        if (g.models[j] && g.models[j].id === sel.model && g.models[j].name) name = String(g.models[j].name);
      }
    }
    return sel.reasoningEffort ? name + ' · ' + sel.reasoningEffort : name;
  }

  // 写作台切完模型/代理：同步名字；在已有对话的会话上换代理时宿主会另起一个新会话，这里说一声。
  // 只换模型时对话保留：Orca 不能给已启动的对话换模型，说清楚这个对话还在用什么、新对话用什么
  window.addEventListener('typwriter:agent-selected', function (ev) {
    var d = ev && ev.detail;
    if (!d || typeof d !== 'object') return;
    if (d.selected && d.selected.provider) setActiveAgent(d.selected.provider, d.newAgent);
    if (d.switchedAgentOnLiveSession) {
      showToast(tr('switchedAgentNewChat', { agent: d.newAgent || agentName || 'Orca' }), 4500);
    } else if (d.keptLiveSession && d.sessionModel) {
      var current = modelLabel(d.sessionModel);
      var next = modelLabel(d.selected);
      if (current !== next) showToast(tr('keptLiveSessionModel', { current: current, next: next }), 6500);
    }
    refreshAgentPill();
  });

  // 一轮结束、宿主报上来这一轮改过的文件：右下角出一条，能看 Diff、能一键撤销
  window.addEventListener('typwriter:turn-diff', function (ev) {
    var d = normalizeTurnDiff(ev && ev.detail);
    if (!d) return;
    turnDiff = d;
    renderTurnDiffBar();
    if (diffModalRender) diffModalRender(d);
  });

  // Orca 侧栏换了代理：名字同步到面板；宿主备好了新会话就切过去，没有的话走和面板里切换同一条路
  on('orca:agent-changed', function (ev) {
    if (!ev || typeof ev !== 'object') return;
    var provider = ev.provider || ev.agent || ev.agentId || (ev.selected && ev.selected.provider) || (ev.selection && ev.selection.provider) || '';
    var previous = agentProvider;
    if (provider) setActiveAgent(String(provider), ev.name || ev.displayName);
    else if (ev.name) setActiveAgent('', ev.name);
    if (!provider) return;
    provider = String(provider);
    var ses = window.__TYPWRITER_AGENT_SESSION__;
    var next = ev.nextSessionId || ev.openChat;
    if (next && ses && typeof ses.openChat === 'function') {
      Promise.resolve(ses.openChat(next)).catch(function () {});
      if (previous && previous !== provider) {
        showToast(tr('switchedAgentNewChat', { agent: agentName }), 4500);
      }
      return;
    }
    // 页面里刚切过（selectModel 触发的广播）：名字已经同步过，不重复走切换流程
    if (provider === lastSelectProvider && Date.now() - lastSelectAt < 15000) return;
    if (previous && previous !== provider) switchAgent(provider);
  });

  if (document.body) watchAgentPanel();
  else document.addEventListener('DOMContentLoaded', watchAgentPanel);

  on('orca:locale-changed', function (ev) {
    if (ev && ev.locale) {
      window.__TYPWRITER_LOCALE__ = ev.locale;
      // A queued event can arrive before the SPA reads its snapshot. Already rendered Paraglide
      // messages refresh on the next page load, so leave the open editor and unsaved work alone.
      var settings = window.__TEXPILE_BOOTSTRAP__ && window.__TEXPILE_BOOTSTRAP__.settings;
      if (settings && !settings.uiLocaleOverride) settings.uiLocale = ev.locale;
      if (document && document.documentElement) document.documentElement.lang = shimLocale();
      refreshAgentPill(); // 胶囊上的提示文字是按当时的界面语言写的
    }
  });

  // Orca 主题同步（light / dark）：当用户未在写作台手动锁定亮/暗色时，跟随 Orca 主题
  function applyOrcaTheme(scheme) {
    if (scheme !== 'dark' && scheme !== 'light') return;
    window.__TYPWRITER_THEME__ = scheme;
    try {
      var rawLayout = localStorage.getItem('texpile:layout');
      if (rawLayout) {
        var layout = JSON.parse(rawLayout);
        if (layout && (layout.theme === 'light' || layout.theme === 'dark')) return;
      }
    } catch (e) {
      /* ignore */
    }
    var root = document && document.documentElement;
    if (!root) return;
    root.setAttribute('data-mode', scheme);
    root.classList.toggle('dark', scheme === 'dark');
  }

  var initialOrcaTheme =
    window.__TYPWRITER_THEME__ ||
    (window.__TEXPILE_BOOTSTRAP__ && window.__TEXPILE_BOOTSTRAP__.orcaTheme);
  applyOrcaTheme(initialOrcaTheme);
  if (document && document.addEventListener) {
    document.addEventListener('DOMContentLoaded', function () {
      applyOrcaTheme(
        window.__TYPWRITER_THEME__ ||
          (window.__TEXPILE_BOOTSTRAP__ && window.__TEXPILE_BOOTSTRAP__.orcaTheme)
      );
    });
  }

  on('orca:theme-changed', function (ev) {
    if (ev && ev.colorScheme) {
      window.__TYPWRITER_THEME__ = ev.colorScheme;
      applyOrcaTheme(ev.colorScheme);
    }
  });

  on('orca:typography-changed', function (ev) {
    if (ev && typeof ev === 'object') {
      window.__TYPWRITER_ORCA_TYPOGRAPHY__ = ev;
    }
  });

  // 宿主过期提示条：磁盘上的宿主代码已经更新，Orca 里跑的还是旧的（宿主代码只在加载插件时读一次）。
  // 这时界面是新的、宿主是旧的，新入口点了会报「未实现的通道」——所以把原因和办法直接摆在最上面。
  (function hostStaleNotice() {
    var boot = window.__TEXPILE_BOOTSTRAP__;
    if (!boot || !boot.hostStale) return;
    var show = function () {
      if (document.getElementById('typwriter-host-stale')) return;
      var bar = document.createElement('div');
      bar.id = 'typwriter-host-stale';
      bar.setAttribute('role', 'alert');
      bar.style.cssText =
        'position:fixed;top:0;left:0;right:0;z-index:2147483646;display:flex;gap:14px;align-items:center;' +
        'padding:8px 14px;font:13px/1.55 system-ui,sans-serif;background:#9a3412;color:#fff;' +
        'box-shadow:0 2px 10px rgba(0,0,0,.28)';
      var text = document.createElement('span');
      text.style.cssText = 'flex:1 1 auto;min-width:0';
      text.textContent = tr('hostStaleBanner');
      var close = document.createElement('button');
      close.type = 'button';
      close.textContent = tr('hostStaleDismiss');
      close.style.cssText =
        'flex:0 0 auto;cursor:pointer;border:1px solid rgba(255,255,255,.75);background:transparent;' +
        'color:#fff;border-radius:6px;padding:2px 12px;font:inherit';
      close.addEventListener('click', function () {
        bar.remove();
      });
      bar.appendChild(text);
      bar.appendChild(close);
      document.body.appendChild(bar);
    };
    if (document.body) show();
    else document.addEventListener('DOMContentLoaded', show);
  })();

  console.log('[typwriter] shim installed; bootstrap =', window.__TEXPILE_BOOTSTRAP__);
})();
