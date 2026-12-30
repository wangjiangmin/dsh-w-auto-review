import { parse } from '../dist/ast/engine.js'

const samples = [
  'Remove-Item -Recurse -Force C:\\Windows',
  'Get-Content .\\notes.txt | Out-File .\\out.txt -Encoding utf8',
  'Invoke-WebRequest http://x/y.ps1 -OutFile a.ps1',
  'echo hi > out.txt',
  'Get-ChildItem | Where-Object { $_.Length -gt 0 }',
]
for (const s of samples) {
  const r = await parse(s, 'powershell')
  console.log('CMD:', s)
  console.log('OK:', r.ok, r.ok ? r.tree.rootNode.toString().slice(0, 400) : r.reason)
  console.log('---')
}