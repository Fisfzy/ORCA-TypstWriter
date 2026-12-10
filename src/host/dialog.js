import { spawn } from 'node:child_process';
import { statSync } from 'node:fs';
import { basename, dirname, isAbsolute, resolve, sep } from 'node:path';

const DIALOG_TIMEOUT_MS = 300_000;
const ALL_FILES_FILTER = 'All files (*.*)|*.*';

function run(command, args, env) {
  return new Promise((finish) => {
    let child;
    try {
      child = spawn(command, args, {
        windowsHide: true,
        env: { ...process.env, ...env },
        stdio: ['ignore', 'pipe', 'ignore']
      });
    } catch {
      finish({ code: -1, out: '', unavailable: false });
      return;
    }
    let out = '';
    const timeout = setTimeout(() => {
      child.kill();
      finish({ code: -1, out: '', unavailable: false });
    }, DIALOG_TIMEOUT_MS);
    child.stdout.setEncoding('utf8').on('data', (chunk) => { out += chunk; });
    child.once('error', (error) => {
      clearTimeout(timeout);
      finish({ code: -1, out: '', unavailable: error.code === 'ENOENT' });
    });
    child.once('close', (code) => {
      clearTimeout(timeout);
      finish({ code: code ?? -1, out: out.replace(/\r?\n$/, ''), unavailable: false });
    });
  });
}

function isDirectory(path) {
  try {
    return statSync(path, { throwIfNoEntry: false })?.isDirectory() ?? false;
  } catch {
    return false;
  }
}

function dialogLocation(defaultPath) {
  if (!defaultPath) return { directory: '', name: '' };
  const target = resolve(String(defaultPath));
  if (isDirectory(target)) return { directory: target, name: '' };
  const parent = dirname(target);
  return { directory: isDirectory(parent) ? parent : '', name: basename(target) };
}

function normalizeExtensions(extensions) {
  const values = Array.isArray(extensions) ? extensions : [extensions];
  const normalized = values
    .filter((value) => typeof value === 'string')
    .map((value) => value.trim().replace(/^\*?\./, '').toLowerCase())
    .filter((value) => value === '*' || /^[^\\/\s;|*?]+$/u.test(value));
  return [...new Set(normalized)];
}

function fileFilters(filters, extensions) {
  const custom = Array.isArray(filters) ? filters.flatMap((filter) => {
    const types = normalizeExtensions(filter?.extensions);
    if (types.length === 0) return [];
    const name = String(filter?.name ?? '').replace(/[\r\n|]/g, ' ').trim();
    return [{ name, types }];
  }) : [];
  if (custom.length > 0) return custom;
  const types = normalizeExtensions(extensions);
  return types.length > 0 ? [{ name: '', types }] : [];
}

function patternsFor({ types }, allPattern) {
  return types.includes('*') ? [allPattern] : types.map((type) => '*.' + type);
}

function filterName({ name, types }, patterns) {
  if (name) return name;
  if (types.includes('*')) return 'All files (' + patterns[0] + ')';
  const label = types.map((type) => type.toUpperCase()).join(', ');
  return label + ' (' + patterns.join(';') + ')';
}

function windowsFilter(groups) {
  if (groups.length === 0) return ALL_FILES_FILTER;
  return groups.map((group) => {
    const patterns = patternsFor(group, '*.*');
    return filterName(group, patterns) + '|' + patterns.join(';');
  }).join('|');
}

export function buildWindowsFilter(filters, extension) {
  return windowsFilter(fileFilters(filters, extension));
}

const WINDOWS_OWNER_START = [
  '$ErrorActionPreference = [System.Management.Automation.ActionPreference]::Stop',
  '[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)',
  'Add-Type -AssemblyName System.Windows.Forms',
  '[System.Windows.Forms.Application]::EnableVisualStyles()',
  '$owner = New-Object System.Windows.Forms.Form',
  '$owner.TopMost = $true',
  "$owner.StartPosition = 'CenterScreen'",
  '$owner.ShowInTaskbar = $false',
  '$owner.Opacity = 0',
  '$owner.Width = 1',
  '$owner.Height = 1',
  'try {',
  '  $owner.Show()',
  '  $owner.Activate()'
].join('\n');

const WINDOWS_OWNER_END = [
  '} finally {',
  '  $owner.Close()',
  '  $owner.Dispose()',
  '}'
].join('\n');

function runWindows(body, env) {
  const powershell = process.env.SystemRoot
    ? process.env.SystemRoot + '\\System32\\WindowsPowerShell\\v1.0\\powershell.exe'
    : 'powershell.exe';
  const script = [WINDOWS_OWNER_START, body, WINDOWS_OWNER_END].join('\n');
  return run(powershell, ['-NoProfile', '-NonInteractive', '-STA', '-Command', script], env);
}

const WINDOWS_FOLDER_DIALOG = [
  '$d = New-Object System.Windows.Forms.FolderBrowserDialog',
  'try {',
  '  $d.Description = $env:TYPWRITER_TITLE',
  "  if ($d.PSObject.Properties['UseDescriptionForTitle']) { $d.UseDescriptionForTitle = $true }",
  '  if ($env:TYPWRITER_DIR) { $d.SelectedPath = $env:TYPWRITER_DIR }',
  '  if ($d.ShowDialog($owner) -eq [System.Windows.Forms.DialogResult]::OK) { Write-Output $d.SelectedPath }',
  '} finally { $d.Dispose() }'
].join('\n');

const WINDOWS_FILE_DIALOG = [
  "if ($env:TYPWRITER_MODE -eq 'save') {",
  '  $d = New-Object System.Windows.Forms.SaveFileDialog',
  '  $d.OverwritePrompt = $true',
  '  $d.DefaultExt = $env:TYPWRITER_EXTENSION',
  '} else {',
  '  $d = New-Object System.Windows.Forms.OpenFileDialog',
  '  $d.CheckFileExists = $true',
  '}',
  'try {',
  '  $d.Title = $env:TYPWRITER_TITLE',
  '  if ($env:TYPWRITER_DIR) { $d.InitialDirectory = $env:TYPWRITER_DIR }',
  '  if ($env:TYPWRITER_NAME) { $d.FileName = $env:TYPWRITER_NAME }',
  '  $d.Filter = $env:TYPWRITER_FILTER',
  '  if ($d.ShowDialog($owner) -eq [System.Windows.Forms.DialogResult]::OK) { Write-Output $d.FileName }',
  '} finally { $d.Dispose() }'
].join('\n');

const WINDOWS_MESSAGE_BOX = [
  '$labels = @(ConvertFrom-Json -InputObject $env:TYPWRITER_BUTTONS)',
  '$message = [string]$env:TYPWRITER_MESSAGE',
  'if ($labels.Count -eq 1 -and $env:TYPWRITER_STANDARD_OK) {',
  '  $result = [System.Windows.Forms.MessageBox]::Show($owner, $message, $env:TYPWRITER_TITLE, [System.Windows.Forms.MessageBoxButtons]::OK)',
  '  if ($result -eq [System.Windows.Forms.DialogResult]::OK) { Write-Output 0 }',
  '  return',
  '}',
  '$d = New-Object System.Windows.Forms.Form',
  'try {',
  '  $d.Text = $env:TYPWRITER_TITLE',
  '  $d.TopMost = $true',
  "  $d.StartPosition = 'CenterParent'",
  "  $d.FormBorderStyle = 'FixedDialog'",
  '  $d.ShowInTaskbar = $false',
  '  $d.MinimizeBox = $false',
  '  $d.MaximizeBox = $false',
  '  $d.AutoSize = $true',
  "  $d.AutoSizeMode = 'GrowAndShrink'",
  '  $layout = New-Object System.Windows.Forms.FlowLayoutPanel',
  "  $layout.FlowDirection = 'TopDown'",
  '  $layout.WrapContents = $false',
  '  $layout.AutoSize = $true',
  '  $layout.Padding = New-Object System.Windows.Forms.Padding(16)',
  '  $d.Controls.Add($layout)',
  '  $label = New-Object System.Windows.Forms.Label',
  '  $label.Text = $message',
  '  $label.UseMnemonic = $false',
  '  $label.AutoSize = $true',
  '  $label.MaximumSize = New-Object System.Drawing.Size(540, 0)',
  '  $layout.Controls.Add($label)',
  '  $actions = New-Object System.Windows.Forms.FlowLayoutPanel',
  '  $actions.AutoSize = $true',
  '  $actions.MaximumSize = New-Object System.Drawing.Size(540, 0)',
  '  $layout.Controls.Add($actions)',
  '  for ($i = 0; $i -lt $labels.Count; $i++) {',
  '    $button = New-Object System.Windows.Forms.Button',
  "    $button.Text = $labels[$i].Replace('&', '&&')",
  '    $button.AutoSize = $true',
  '    $button.Tag = $i',
  '    $button.Add_Click({ param($sender, $eventArgs) $sender.FindForm().Tag = $sender.Tag })',
  '    $button.DialogResult = [System.Windows.Forms.DialogResult]::OK',
  '    $actions.Controls.Add($button)',
  '    if ($i -eq 0) { $d.AcceptButton = $button }',
  '  }',
  '  if ($d.ShowDialog($owner) -eq [System.Windows.Forms.DialogResult]::OK -and $null -ne $d.Tag) { Write-Output $d.Tag }',
  '} finally { $d.Dispose() }'
].join('\n');

const MAC_FILE_DIALOG = [
  "ObjC.import('AppKit');",
  'function run(args) {',
  '  const [mode, title, directory, name, extensions] = args;',
  '  const app = $.NSApplication.sharedApplication;',
  '  app.setActivationPolicy($.NSApplicationActivationPolicyAccessory);',
  "  const saving = mode === 'save';",
  '  const panel = saving ? $.NSSavePanel.savePanel : $.NSOpenPanel.openPanel;',
  '  panel.title = $(title);',
  '  if (directory) panel.directoryURL = $.NSURL.fileURLWithPath($(directory));',
  '  const types = JSON.parse(extensions);',
  '  if (types.length) panel.allowedFileTypes = $(types);',
  '  if (saving) {',
  '    panel.nameFieldStringValue = $(name);',
  '    panel.allowsOtherFileTypes = true;',
  '  } else {',
  "    panel.canChooseDirectories = mode === 'folder';",
  "    panel.canChooseFiles = mode === 'file';",
  '  }',
  '  app.activateIgnoringOtherApps(true);',
  '  if (panel.runModal === $.NSModalResponseOK) return ObjC.unwrap(panel.URL.path);',
  '}'
].join('\n');

const MAC_MESSAGE_BOX = [
  "ObjC.import('AppKit');",
  'function run(args) {',
  '  const [title, text, buttons] = args;',
  '  const app = $.NSApplication.sharedApplication;',
  '  app.setActivationPolicy($.NSApplicationActivationPolicyAccessory);',
  '  const alert = $.NSAlert.alloc.init;',
  '  alert.messageText = $(title);',
  '  alert.informativeText = $(text);',
  '  for (const button of JSON.parse(buttons)) alert.addButtonWithTitle($(button));',
  '  app.activateIgnoringOtherApps(true);',
  '  return String(alert.runModal - $.NSAlertFirstButtonReturn);',
  '}'
].join('\n');

function runMac(script, args) {
  return run('osascript', ['-l', 'JavaScript', '-e', script, '--', ...args]);
}

async function runLinuxFileDialog(mode, title, directory, name, groups) {
  const start = directory ? directory + (directory.endsWith(sep) ? '' : sep) + name : name;
  const args = ['--file-selection', '--title=' + title];
  if (start) args.push('--filename=' + start);
  if (mode === 'folder') args.push('--directory');
  if (mode === 'save') args.push('--save', '--confirm-overwrite');
  for (const group of groups) {
    const patterns = patternsFor(group, '*');
    args.push('--file-filter=' + filterName(group, patterns) + ' | ' + patterns.join(' '));
  }
  const result = await run('zenity', args);
  if (!result.unavailable) return result;

  const action = {
    folder: '--getexistingdirectory',
    file: '--getopenfilename',
    save: '--getsavefilename'
  }[mode];
  const kdeArgs = ['--title=' + title, action, '--', start || '.'];
  if (groups.length) {
    const filter = groups.map((group) => {
      const patterns = patternsFor(group, '*');
      const name = group.name || (group.types.includes('*') ? 'All files' : group.types.join(', ').toUpperCase());
      return name + ' (' + patterns.join(' ') + ')';
    }).join(';;');
    kdeArgs.push(filter);
  }
  return run('kdialog', kdeArgs);
}

async function pickPath({ mode, defaultPath, title, filters, extensions, logger }) {
  const { directory, name } = dialogLocation(defaultPath);
  const groups = fileFilters(filters, extensions);
  const fileName = mode === 'folder' ? '' : name || (mode === 'save' ? 'export.' + extensions : '');
  let result;
  if (process.platform === 'win32') {
    const script = mode === 'folder' ? WINDOWS_FOLDER_DIALOG : WINDOWS_FILE_DIALOG;
    result = await runWindows(script, {
      TYPWRITER_MODE: mode,
      TYPWRITER_TITLE: title,
      TYPWRITER_DIR: directory,
      TYPWRITER_NAME: fileName,
      TYPWRITER_FILTER: windowsFilter(groups),
      TYPWRITER_EXTENSION: mode === 'save' ? extensions : ''
    });
  } else if (process.platform === 'darwin') {
    const types = [...new Set(groups.flatMap((group) => group.types))];
    result = await runMac(MAC_FILE_DIALOG, [
      mode, title, directory, fileName, JSON.stringify(types.includes('*') ? [] : types)
    ]);
  } else if (process.platform === 'linux') {
    result = await runLinuxFileDialog(mode, title, directory, fileName, groups);
  }
  if (result?.code !== 0 || !isAbsolute(result.out)) return null;
  logger?.write?.('[dialog] 已选择路径 ' + result.out);
  return result.out;
}

export async function openFolderDialog({ defaultPath = '', title = '选择论文文件夹', logger } = {}) {
  return pickPath({ mode: 'folder', defaultPath, title: String(title || '选择论文文件夹'), logger });
}

export async function openFileDialog({ defaultPath = '', title = '选择文件', filters = null, extensions = null, logger } = {}) {
  return pickPath({ mode: 'file', defaultPath, title: String(title || '选择文件'), filters, extensions, logger });
}

export async function saveFileDialog({ defaultPath = '', title = '保存', extension = 'pdf', logger } = {}) {
  const type = normalizeExtensions(extension).find((value) => value !== '*') || 'pdf';
  return pickPath({
    mode: 'save',
    defaultPath,
    title: String(title || '保存'),
    filters: [{ extensions: [type] }, { extensions: ['*'] }],
    extensions: type,
    logger
  });
}

function responseFrom(result, buttons) {
  if (result.code !== 0 || !/^\d+$/.test(result.out)) return null;
  const index = Number(result.out);
  return index < buttons.length ? index : null;
}

async function linuxMessageBox(title, message, buttons) {
  const zenity = await run('zenity', [
    '--info', '--no-markup', '--title=' + title, '--text=' + message,
    '--ok-label=' + buttons[0], ...buttons.slice(1).map((button) => '--extra-button=' + button)
  ]);
  if (!zenity.unavailable) {
    if (zenity.code === 0 && !zenity.out) return 0;
    const index = buttons.indexOf(zenity.out, 1);
    return (zenity.code === 0 || zenity.code === 1) && index >= 1 ? index : null;
  }

  const kdeArgs = ['--title=' + title];
  if (buttons.length === 1) {
    const result = await run('kdialog', [...kdeArgs, '--ok-label=' + buttons[0], '--msgbox', '--', message]);
    return result.code === 0 ? 0 : null;
  }
  if (buttons.length <= 3) {
    kdeArgs.push('--yes-label=' + buttons[0], '--no-label=' + buttons[1]);
    if (buttons.length === 3) kdeArgs.push('--cancel-label=' + buttons[2]);
    const action = buttons.length === 2 ? '--yesno' : '--yesnocancel';
    const result = await run('kdialog', [...kdeArgs, action, '--', message]);
    return result.code >= 0 && result.code < buttons.length ? result.code : null;
  }
  const choices = buttons.flatMap((button, index) => [String(index), button]);
  return responseFrom(await run('kdialog', [...kdeArgs, '--menu', '--', message, ...choices]), buttons);
}

export async function messageBoxDialog({ title = '提示', message = '', detail = '', buttons = ['确定'], logger } = {}) {
  const labels = Array.isArray(buttons) && buttons.length > 0 ? buttons.map(String) : ['确定'];
  const caption = String(title || '提示');
  const text = [message, detail].map((value) => String(value ?? '')).filter(Boolean).join('\n\n');
  let response = null;
  if (process.platform === 'win32') {
    const result = await runWindows(WINDOWS_MESSAGE_BOX, {
      TYPWRITER_TITLE: caption,
      TYPWRITER_MESSAGE: text,
      TYPWRITER_BUTTONS: JSON.stringify(labels),
      TYPWRITER_STANDARD_OK: labels[0] === '确定' || labels[0] === 'OK' ? '1' : ''
    });
    response = responseFrom(result, labels);
  } else if (process.platform === 'darwin') {
    const result = await runMac(MAC_MESSAGE_BOX, [caption, text, JSON.stringify(labels)]);
    response = responseFrom(result, labels);
  } else if (process.platform === 'linux') {
    response = await linuxMessageBox(caption, text, labels);
  }
  if (response === null) return null;
  logger?.write?.('[dialog] 已选择按钮 ' + response);
  return { response };
}
