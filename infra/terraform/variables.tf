# Global-scale IaC template — PLACEHOLDERS ONLY, no secrets, no
# provider account wired. Activation = pick a cloud, replace the
# terraform_data placeholders in main.tf with real resources
# (LB, container service, managed Postgres + replicas, Redis,
# PgBouncer, CDN, object storage), supply secrets via the cloud
# secret manager, then apply to STAGING first.
# See docs/global-scale-activation-checklist.md.

variable "environment" {
  type    = string
  default = "staging"
  validation {
    condition     = contains(["staging", "production"], var.environment)
    error_message = "environment must be staging or production"
  }
}

variable "region" {
  type    = string
  default = "CHANGE_ME_REGION" # e.g. eu-central-1 / fra1 — near Egypt users
}

variable "stage_concurrent_users" {
  type    = number
  default = 10000
  validation {
    condition     = contains([10000, 50000, 100000, 250000, 500000, 1000000], var.stage_concurrent_users)
    error_message = "stage must be one of 10k/50k/100k/250k/500k/1M concurrent"
  }
}

variable "api_image" {
  type    = string
  default = "CHANGE_ME_REGISTRY/diarb-negm-api:CHANGE_ME_TAG"
}

variable "domain" {
  type    = string
  default = "CHANGE_ME_DOMAIN"
}

# Secret VALUES never go in tfvars. These are names/ARNs of
# entries in the cloud secret manager, injected at runtime.
variable "secret_refs" {
  type = map(string)
  default = {
    database_url            = "CHANGE_ME_SECRET_REF"
    scheduler_lock_db_url   = "CHANGE_ME_SECRET_REF"
    redis_url               = "CHANGE_ME_SECRET_REF"
    jwt_secret              = "CHANGE_ME_SECRET_REF"
    vapid_private_key       = "CHANGE_ME_SECRET_REF"
  }
}
