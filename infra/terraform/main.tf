# Staged sizing model (THEORETICAL targets from the 1M-concurrent
# architecture addendum — each stage is gated by load evidence,
# see load/README.md). terraform_data placeholders stand in for
# real cloud resources so this template validates offline with
# zero provider downloads and zero spend.
terraform {
  required_version = ">= 1.5, < 2.0"
}

# State (coverage-infra P2-4): before ANY real activation, configure
# an encrypted, locked remote backend (e.g. S3+DynamoDB / GCS) in a
# separate backend.tf — local state with secret refs must never be
# the production record. Template-only until then.
# backend "s3" { encrypt = true  # + bucket/key/region/lock table }

check "no_placeholders_in_production" {
  assert {
    condition = var.environment != "production" || (
      !strcontains(var.region, "CHANGE_ME") &&
      !strcontains(var.domain, "CHANGE_ME") &&
      !strcontains(var.api_image, "CHANGE_ME") &&
      alltrue([for v in values(var.secret_refs) : !strcontains(v, "CHANGE_ME")])
    )
    error_message = "environment=production with CHANGE_ME placeholders is refused: fill region/domain/api_image/secret_refs first"
  }
}

locals {
  # stage => posture. api_replicas assumes the cache/CDN/query
  # work in this branch is ON; gateway_nodes at 50k SSE conn each.
  stages = {
    "10000"   = { api_replicas = 4, gateway_nodes = 3, db_replicas = 1, redis_nodes = 1 }
    "50000"   = { api_replicas = 12, gateway_nodes = 4, db_replicas = 2, redis_nodes = 3 }
    "100000"  = { api_replicas = 24, gateway_nodes = 6, db_replicas = 3, redis_nodes = 3 }
    "250000"  = { api_replicas = 48, gateway_nodes = 10, db_replicas = 3, redis_nodes = 6 }
    "500000"  = { api_replicas = 96, gateway_nodes = 18, db_replicas = 5, redis_nodes = 6 }
    "1000000" = { api_replicas = 192, gateway_nodes = 30, db_replicas = 5, redis_nodes = 9 }
  }
  stage = local.stages[tostring(var.stage_concurrent_users)]

  # Env contract for API replicas (values from secret manager).
  api_env = {
    NODE_ENV                  = "production"
    DB_POOL_MODE              = "transaction" # PgBouncer in front
    DB_POOL_MAX               = "5"           # replicas x max <= pooler ceiling
    SCALE_REDIS_ENABLED       = "true"
    SCALE_CACHE_ENABLED       = "true"
    SCALE_RATE_LIMIT_REDIS    = "true"
    SCALE_SSE_REDIS           = "true"
    SCALE_QUEUE_ENABLED       = "true"
    SCALE_CDN_ENABLED         = "true"
    SCHEDULER_ENABLED         = "true" # leader lock elects one runner
  }
}

# --- Placeholders: replace each with the cloud's real resource ---
resource "terraform_data" "load_balancer" {
  input = { domain = var.domain, region = var.region, tls = true, http2 = true }
}
resource "terraform_data" "api_service" {
  input = {
    image    = var.api_image
    replicas = local.stage.api_replicas
    env      = local.api_env
    health   = "/health"        # liveness
    ready    = "/health/ready"  # readiness (DB ping)
  }
}
resource "terraform_data" "realtime_gateway" {
  input = { nodes = local.stage.gateway_nodes, max_conn_per_node = 50000, lb = "L4" }
}
resource "terraform_data" "postgres" {
  input = {
    primary   = 1
    replicas  = local.stage.db_replicas
    pgbouncer = { pool_mode = "transaction", track_extra_parameters = "statement_timeout,lock_timeout,idle_in_transaction_session_timeout", query_wait_timeout = 5 }
    backups   = "PITR + nightly snapshot, restore-tested"
  }
}
resource "terraform_data" "redis" {
  input = { nodes = local.stage.redis_nodes, eviction = "allkeys-lru", persistence = "AOF" }
}
resource "terraform_data" "cdn" {
  input = { origin = var.domain, cache_public_lists = true, private_no_store = true }
}
resource "terraform_data" "object_storage" {
  input = { purpose = "product/vendor images + backups", versioning = true }
}
resource "terraform_data" "observability" {
  input = { metrics = true, traces = true, log_aggregation = true, slo_alerts = true }
}
