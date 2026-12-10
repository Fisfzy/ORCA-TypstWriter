// Native OS file & folder dialogs (Save File + Open Folder).
// Windows: PowerShell System.Windows.Forms, macOS: osascript, Linux: zenity / kdialog.
import { spawn } from 'node:child_process';
import { isAbsolute } from 'node:path';

function run(command, args, env, mergeStderr = true) {
  return new Promise((resolve) => {
    let out = '';
    const child = spawn(command, args, { windowsHide: true, env: { ...process.env, ...env } });
    child.stdout?.setEncoding('utf8').on('data', (c) => (out += c));
    if (mergeStderr) child.stderr?.on('data', (c) => (out += c));
    else child.stderr?.resume();
    child.on('error', () => resolve({ code: -1, out: '' }));
    child.on('close', (code) => resolve({ code: code ?? -1, out }));
  });
}

/** Pick a folder; returns absolute path or null on cancel/unsupported. */
export async function openFolderDialog({ defaultPath = '', title = '选择论文文件夹', logger } = {}) {
  if (process.platform === 'win32') {
    const script = [
      '[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)',
      'Add-Type -AssemblyName System.Windows.Forms',
      '$d = New-Object System.Windows.Forms.FolderBrowserDialog',
      '$d.Description = $env:TYPWRITER_TITLE',
      '$d.UseDescriptionForTitle = $true',
      'if ($env:TYPWRITER_DIR -and (Test-Path $env:TYPWRITER_DIR)) { $d.SelectedPath = $env:TYPWRITER_DIR }',
      'if ($d.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) { Write-Output $d.SelectedPath }'
    ].join('; ');
    const ps = process.env.SystemRoot
      ? `${process.env.SystemRoot}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`
      : 'powershell.exe';
    const r = await run(
      ps,
      ['-NoProfile', '-NonInteractive', '-STA', '-Command', script],
      {
        TYPWRITER_TITLE: String(title || '选择论文文件夹'),
        TYPWRITER_DIR: String(defaultPath || '')
      },
      false
    );
    const picked = r.out.split(/\r?\n/).map((s) => s.trim()).filter(Boolean).pop() ?? '';
    if (r.code === 0 && picked) {
      logger?.write?.(`[dialog] openFolder -> ${picked}`);
      return picked;
    }
    return null;
  }

  if (process.platform === 'darwin') {
    const r = await run('osascript', [
      '-e',
      `POSIX path of (choose folder with prompt "${String(title || 'Choose Folder').replace(/"/g, '\\"')}")`
    ]);
    const picked = r.out.trim();
    return r.code === 0 && picked ? picked : null;
  }

  if (process.platform === 'linux') {
    const caption = String(title || 'Choose Folder');
    let r = await run('zenity', ['--file-selection', '--directory', `--title=${caption}`], undefined, false);
    if (r.code === -1) {
      r = await run('kdialog', ['--title', caption, '--getexistingdirectory', defaultPath || '.'], undefined, false);
    }
    const picked = r.out.replace(/\n$/, '');
    return r.code === 0 && isAbsolute(picked) ? picked : null;
  }

  return null;
}

/** Pick a save file target; returns absolute path or null on cancel/unsupported. */
export async function saveFileDialog({ defaultPath = '', title = '保存', extension = 'pdf', logger } = {}) {
  const ext = String(extension || 'pdf').replace(/^\./, '');
  if (process.platform === 'win32') {
    const script = [
      '[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)',
      'Add-Type -AssemblyName System.Windows.Forms',
      '$d = New-Object System.Windows.Forms.SaveFileDialog',
      '$d.Title = $env:TYPWRITER_TITLE',
      '$d.FileName = $env:TYPWRITER_NAME',
      '$d.Filter = $env:TYPWRITER_FILTER',
      '$d.OverwritePrompt = $true',
      'if ($d.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) { Write-Output $d.FileName }'
    ].join('; ');
    const ps = process.env.SystemRoot
      ? `${process.env.SystemRoot}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`
      : 'powershell.exe';
    const r = await run(
      ps,
      ['-NoProfile', '-NonInteractive', '-STA', '-Command', script],
      {
        TYPWRITER_TITLE: String(title || '保存'),
        TYPWRITER_NAME: defaultPath ? String(defaultPath).split(/[\\/]/).pop() : `export.${ext}`,
        TYPWRITER_FILTER: `${ext.toUpperCase()} (*.${ext})|*.${ext}|所有文件 (*.*)|*.*`
      },
      false
    );
    const picked = r.out.split(/\r?\n/).map((s) => s.trim()).filter(Boolean).pop() ?? '';
    if (r.code === 0 && picked) {
      logger?.write?.(`[dialog] saveFile -> ${picked}`);
      return picked;
    }
    logger?.write?.(`[dialog] saveFile cancelled (exit=${r.code})`);
    return null;
  }

  if (process.platform === 'darwin') {
    const name = defaultPath ? String(defaultPath).split(/[\\/]/).pop() : `export.${ext}`;
    const r = await run('osascript', [
      '-e',
      `POSIX path of (choose file name with prompt "${String(title || 'Save').replace(/"/g, '\\"')}" default name "${name.replace(/"/g, '\\"')}")`
    ]);
    const picked = r.out.trim();
    return r.code === 0 && picked ? picked : null;
  }

  if (process.platform === 'linux') {
    const name = String(defaultPath || `export.${ext}`);
    const caption = String(title || 'Save');
    const filter = `${ext.toUpperCase()} (*.${ext})`;
    let r = await run(
      'zenity',
      [
        '--file-selection',
        '--save',
        '--confirm-overwrite',
        `--title=${caption}`,
        `--filename=${name}`,
        `--file-filter=${filter} | *.${ext}`,
        '--file-filter=All files | *'
      ],
      undefined,
      false
    );
    if (r.code === -1) {
      r = await run('kdialog', ['--title', caption, '--getsavefilename', name, `${filter};;All files (*)`], undefined, false);
    }
    const picked = r.out.replace(/\n$/, '');
    return r.code === 0 && isAbsolute(picked) ? picked : null;
  }

  logger?.write?.('[dialog] saveFile unsupported on this platform');
  return null;
}
