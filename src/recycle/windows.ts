/**
 * src/recycle/windows.ts —— Windows 侧「移入系统回收站」（旧 lib/recycle.js 的 WINDOWS_PS /
 * buildWindowsRecycleInvocation / decodePsResults / recycleWindows 逐字符迁移）。
 *
 * 内联 PowerShell 脚本通过 -EncodedCommand 传入（不落盘脚本文件），只经环境变量
 * WJM_RECYCLE_PAYLOAD_FILE 传 payload 路径：
 *   - 先探测 `<卷标>\$Recycle.Bin\<SID>` 可写（沙箱下 SHFileOperation 会静默永久删除），
 *   - 按路径大小/文件数上限保护，
 *   - 删除后校验新的 `$I` 索引，未在回收站确认即报 failed（绝不回退永久删除）。
 * 脚本输出一行 base64(UTF-8 JSON)，避免控制台代码页导致中文路径/原因乱码。
 */
import { execFile as execFileCallback } from 'node:child_process'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'

import { normalizeLimits, type RecycleOutcome } from './limits.js'

const execFile = promisify(execFileCallback)

/**
 * Windows 内联 PowerShell 脚本。只通过环境变量传入 payload 文件路径，脚本本身不写盘。
 * 输出一行 base64(UTF-8 JSON)，避免控制台代码页导致中文路径/原因乱码。
 */
const WINDOWS_PS = String.raw`
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$payload = [System.IO.File]::ReadAllText($env:WJM_RECYCLE_PAYLOAD_FILE, [System.Text.Encoding]::UTF8) | ConvertFrom-Json
$paths = @($payload.paths)
$maxBytes = [long]$payload.maxBytes
$maxEntries = [int]$payload.maxEntries
$me = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$binState = @{}

function Get-SidDir([string]$volume) {
  return [System.IO.Path]::Combine($volume, '$Recycle.Bin', $me)
}
function Initialize-Bin([string]$sidDir) {
  if (-not [System.IO.Directory]::Exists($sidDir)) {
    try { [void][System.IO.Directory]::CreateDirectory($sidDir) } catch { return 'denied' }
  }
  $probe = [System.IO.Path]::Combine($sidDir, ('wjm_probe_{0}.tmp' -f [System.IO.Path]::GetRandomFileName()))
  try { [System.IO.File]::WriteAllText($probe, 'x') } catch { return 'denied' }
  finally { try { if ([System.IO.File]::Exists($probe)) { [System.IO.File]::Delete($probe) } } catch { } }
  return 'ok'
}
function Get-BinIndexNames([string]$sidDir) {
  $names = New-Object System.Collections.Generic.List[string]
  try { foreach ($f in [System.IO.Directory]::EnumerateFiles($sidDir, '$I*')) { $names.Add([System.IO.Path]::GetFileName($f)) } } catch { }
  return $names
}
function Read-BinIndexPath([string]$file) {
  try {
    $b = [System.IO.File]::ReadAllBytes($file)
    foreach ($offset in 24, 28) {
      if ($b.Length -le $offset) { continue }
      $s = [System.Text.Encoding]::Unicode.GetString($b, $offset, $b.Length - $offset)
      $z = $s.IndexOf([char]0)
      if ($z -ge 0) { $s = $s.Substring(0, $z) }
      $candidate = $s.Trim()
      if ($candidate -match '^[A-Za-z]:\\' -or $candidate -match '^\\\\') { return $candidate }
    }
    return $null
  } catch { return $null }
}
function ConvertTo-LongPath([string]$value) {
  if ($value.StartsWith('\\?\')) { return $value }
  if ($value.StartsWith('\\')) { return '\\?\UNC\' + $value.Substring(2) }
  return '\\?\' + $value
}
function Measure-Target([string]$full) {
  $bytes = [long]0
  $files = 0
  $tooBig = $false
  try {
    if ([System.IO.File]::Exists($full)) {
      return @{ Bytes = (New-Object System.IO.FileInfo $full).Length; Files = 1; TooBig = $false }
    }
    $stack = New-Object System.Collections.Generic.Stack[string]
    $stack.Push($full)
    while ($stack.Count -gt 0) {
      $dir = $stack.Pop()
      try { $entries = [System.IO.Directory]::EnumerateFileSystemEntries($dir) } catch { continue }
      foreach ($entry in $entries) {
        try { $attr = [System.IO.File]::GetAttributes((ConvertTo-LongPath $entry)) } catch { continue }
        if (($attr -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) { continue }
        if (($attr -band [System.IO.FileAttributes]::Directory) -ne 0) {
          $stack.Push($entry)
        } else {
          $files += 1
          try { $bytes += (New-Object System.IO.FileInfo $entry).Length } catch { }
        }
        if ($files -gt $maxEntries -or $bytes -gt $maxBytes) { return @{ Bytes = $bytes; Files = $files; TooBig = $true } }
      }
    }
  } catch { }
  return @{ Bytes = $bytes; Files = $files; TooBig = $tooBig }
}

$results = New-Object System.Collections.Generic.List[object]
for ($i = 0; $i -lt $paths.Count; $i++) {
  $raw = [string]$paths[$i]
  $status = 'ok'
  $reason = 'recycle'
  $full = $raw
  try {
    if ([string]::IsNullOrWhiteSpace($full)) { $status = 'refused'; $reason = '空路径'; throw 'skip' }
    if ($full.StartsWith('\\?\UNC\')) { $full = '\\' + $full.Substring(8) }
    elseif ($full.StartsWith('\\?\')) { $full = $full.Substring(4) }
    if (-not [System.IO.Path]::IsPathRooted($full)) { $status = 'refused'; $reason = '不是绝对路径'; throw 'skip' }
    try { $full = [System.IO.Path]::GetFullPath($full) } catch { $status = 'refused'; $reason = '路径无效'; throw 'skip' }
    $root = [System.IO.Path]::GetPathRoot($full)
    if ($full.Length -gt $root.Length) { $full = $full.TrimEnd('\') }
    if ([string]::IsNullOrWhiteSpace($root) -or $full.StartsWith('\\')) {
      $status = 'refused'; $reason = '网络/共享路径没有回收站'; throw 'skip'
    }
    if (-not ([System.IO.File]::Exists($full) -or [System.IO.Directory]::Exists($full))) {
      $status = 'refused'; $reason = '目标不存在'; throw 'skip'
    }
    $attrs = [System.IO.File]::GetAttributes((ConvertTo-LongPath $full))
    $isDir = ($attrs -band [System.IO.FileAttributes]::Directory) -ne 0
    $isLink = ($attrs -band [System.IO.FileAttributes]::ReparsePoint) -ne 0
    if ($isLink) {
      if ($isDir) { [System.IO.Directory]::Delete($full, $false) } else { [System.IO.File]::Delete($full) }
      $status = 'ok'; $reason = 'link'; throw 'skip'
    }
    $measure = Measure-Target $full
    if ($measure.TooBig) {
      $status = 'refused'
      $reason = ('超出上限（{0} 个文件 / {1} 字节；上限 {2} 个 / {3} 字节）' -f $measure.Files, $measure.Bytes, $maxEntries, $maxBytes)
      throw 'skip'
    }
    $volume = [System.IO.Path]::GetPathRoot($full)
    if (-not $binState.ContainsKey($volume)) {
      $sidDir = Get-SidDir $volume
      $binState[$volume] = @{ State = (Initialize-Bin $sidDir); SIDDir = $sidDir }
    }
    $state = $binState[$volume]
    if ($state.State -ne 'ok') {
      $status = 'refused'
      $reason = '回收站目录不可写（避免被静默永久删除；需要以可写完整权限重试）'
      throw 'skip'
    }
    $before = Get-BinIndexNames $state.SIDDir
    Add-Type -AssemblyName Microsoft.VisualBasic
    if ($isDir) {
      [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteDirectory($full, [Microsoft.VisualBasic.FileIO.UIOption]::OnlyErrorDialogs, [Microsoft.VisualBasic.FileIO.RecycleOption]::SendToRecycleBin)
    } else {
      [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteFile($full, [Microsoft.VisualBasic.FileIO.UIOption]::OnlyErrorDialogs, [Microsoft.VisualBasic.FileIO.RecycleOption]::SendToRecycleBin)
    }
    if ([System.IO.File]::Exists($full) -or [System.IO.Directory]::Exists($full)) {
      $status = 'failed'; $reason = '删除后仍存在'; throw 'skip'
    }
    $after = Get-BinIndexNames $state.SIDDir
    $matched = $false
    foreach ($name in $after) {
      if ($before.Contains($name)) { continue }
      $indexed = Read-BinIndexPath ([System.IO.Path]::Combine($state.SIDDir, $name))
      if ([string]::IsNullOrEmpty($indexed)) { continue }
      if ($indexed.TrimEnd('\') -ieq $full) { $matched = $true; break }
    }
    if (-not $matched) {
      $status = 'failed'
      $reason = '未在回收站中确认（可能被永久删除，请检查）'
      throw 'skip'
    }
  } catch {
    if ($_.Exception.Message -ne 'skip') {
      $status = 'failed'
      $reason = $_.Exception.Message
    }
  }
  $results.Add([pscustomobject]@{ index = $i; status = $status; reason = $reason })
}

$arr = @($results.ToArray())
$json = ConvertTo-Json -InputObject $arr -Compress -Depth 4
$b64 = [Convert]::ToBase64String([System.Text.Encoding]::UTF8.GetBytes($json))
Write-Output $b64
`

/** 生成 Windows 调用参数（供测试断言：不涉及任何脚本路径）。 */
export function buildWindowsRecycleInvocation(script: string = WINDOWS_PS): { file: string; args: string[] } {
  return {
    file: 'powershell',
    args: [
      '-NoProfile',
      '-NonInteractive',
      '-ExecutionPolicy',
      'Bypass',
      '-EncodedCommand',
      Buffer.from(script, 'utf16le').toString('base64'),
    ],
  }
}

/** PowerShell 输出的单行结果。 */
interface PsResultRow {
  index?: number
  status?: string
  reason?: string
}

function decodePsResults(stdout: string): PsResultRow[] {
  const line = String(stdout ?? '').split(/\r?\n/u).map((item) => item.trim()).filter((item) => item !== '').at(-1)
  if (line === undefined) return []
  try {
    const parsed = JSON.parse(Buffer.from(line, 'base64').toString('utf8'))
    return Array.isArray(parsed) ? parsed : [parsed]
  } catch {
    return []
  }
}

/**
 * 在 Windows 上通过内联 PowerShell 把路径移入系统回收站。
 */
export async function recycleWindows({ paths, maxBytes, maxEntries, logger }: {
  paths: string[]
  maxBytes?: number
  maxEntries?: number
  logger?: any
}): Promise<RecycleOutcome> {
  const result: RecycleOutcome = { moved: [], refused: [], notes: [] }
  const limits = normalizeLimits({ maxBytes, maxEntries })
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'wjm-recycle-'))
  const payloadPath = path.join(tmpDir, 'payload.json')
  try {
    await fs.writeFile(payloadPath, JSON.stringify({ paths, ...limits }), 'utf8')
    const { file, args } = buildWindowsRecycleInvocation()
    let stdout = ''
    try {
      const run = await execFile(file, args, {
        windowsHide: true,
        timeout: 120_000,
        env: { ...process.env, WJM_RECYCLE_PAYLOAD_FILE: payloadPath },
      })
      stdout = run.stdout
    } catch (error: any) {
      logger?.warn?.('[recycle] PowerShell 回收站调用失败', error)
      const detail = error !== null && typeof error === 'object' && typeof error.stderr === 'string'
        ? error.stderr.trim().split(/\r?\n/u).slice(-3).join(' ')
        : ''
      const reason = detail === '' ? '回收站执行失败' : `回收站执行失败：${detail}`
      return { moved: [], refused: paths.map((item) => ({ path: item, reason })), notes: [] }
    }
    const rows = decodePsResults(stdout)
    const byIndex = new Map(rows.map((row) => [Number(row?.index), row]))
    for (let index = 0; index < paths.length; index += 1) {
      const item = paths[index]
      const row = byIndex.get(index)
      if (row === undefined) {
        result.refused.push({ path: item, reason: '回收站未返回该目标的处理结果' })
      } else if (row.status === 'ok') {
        result.moved.push(item)
        if (row.reason === 'link') result.notes.push(`已直接移除符号链接/联接（目标未动，未进回收站）：${item}`)
      } else {
        const reason = typeof row.reason === 'string' && row.reason !== '' ? row.reason : '回收站删除失败'
        result.refused.push({ path: item, reason })
      }
    }
    return result
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {})
  }
}
