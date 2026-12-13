output "stage_posture" {
  value = local.stage
}
output "api_env_contract" {
  value = local.api_env
}
output "activation_note" {
  value = "Template only — no cloud resources exist until placeholders are replaced and applied to staging. See docs/global-scale-activation-checklist.md"
}
