[CmdletBinding(PositionalBinding = $false)]
param(
    [string]$WorkingDirectory = (Get-Location).Path
)

$ErrorActionPreference = "Stop"
if ($args.Count -gt 0) { throw "Unsupported launcher arguments. Ultron routing is fixed." }

$codexHome = if ($env:CODEX_HOME) { $env:CODEX_HOME } else { Join-Path $HOME ".codex" }
foreach ($requiredAgent in @("luna_code_analyst.toml", "luna_researcher.toml", "luna_worker.toml", "sol_worker.toml", "astra_specialist.toml")) {
    if (-not (Test-Path (Join-Path $codexHome "agents\$requiredAgent"))) {
        throw "Codex Ultron agent '$requiredAgent' is not installed. Run install.ps1 first."
    }
}

$packageRoot = Split-Path -Parent $PSScriptRoot
$instructions = Get-Content (Join-Path $packageRoot "instructions\ultron.md") -Raw
$encodedInstructions = $instructions | ConvertTo-Json -Compress
$sandboxMode = if ($env:CODEX_ULTRON_FULL_ACCESS -eq "false") { "workspace-write" } else { "danger-full-access" }
& codex app --config 'model="gpt-6.3-astra"' --config 'model_reasoning_effort="xhigh"' --config 'model_verbosity="low"' --config 'approval_policy="never"' --config ('sandbox_mode="' + $sandboxMode + '"') --config 'sandbox_workspace_write.network_access=true' --config 'web_search="live"' --config 'plugins."browser@openai-bundled".enabled=true' --config 'agents.enabled=true' --config 'agents.max_concurrent_threads_per_session=6' --config 'agents.default_subagent_model="gpt-6-luna"' --config 'agents.default_subagent_reasoning_effort="max"' --config "developer_instructions=$encodedInstructions" $WorkingDirectory
exit $LASTEXITCODE
