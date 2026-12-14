# Sara CRM — Directus with the six extensions BAKED IN.
#
#   docker build -f directus/Dockerfile -t crm/directus:<tag> .
#   (build context is the REPO ROOT, not directus/)
#
# WHY THIS IMAGE EXISTS
#
# Locally and on a VM, `directus/extensions` is BIND-MOUNTED into the stock
# directus/directus:11 image. Fargate cannot bind-mount a host path — there is
# no host — so on ECS the stock image starts with NO extensions and nothing says
# so. The visible symptom is that the admin portal's roles editor simply does
# not exist, because `app-roles-sync` is not there; the rest fail just as
# quietly. That is what the 2026-08-06 ECS deployment shipped.
#
# Baking them in is also better practice than bind-mounting anywhere: the image
# becomes self-describing and versioned, so "which extensions are running?" is
# answered by the image tag rather than by whatever happens to be in a directory
# on some host.
#
# WHAT IS COPIED
#
# All five are self-contained: a package.json plus a single index.js. Four are
# plain-JS hooks with no build step; super-header-interface is a Vue interface
# whose dist/ is committed. So there is nothing to compile here — a builder
# stage would add minutes and change nothing.
#
#   app-roles-sync            hook  — roles editor + brand scoping (admin portal)
#   cast-custom-field-value   hook
#   lock-project-owner        hook
#   notify-on-change          hook
#   super-header-interface    interface (Vue, prebuilt dist/)
#
# If an extension ever gains a real build step, add a builder stage that runs it
# and COPY --from=builder its dist/ — do NOT start bind-mounting again.

FROM directus/directus:11

# CLIENT IP (Dec 2026): Directus 11 defaults IP_TRUST_PROXY to true, so it
# believed a client-written X-Forwarded-For (proved on staging: a fake IP was
# recorded on login). Requests reach Directus through exactly two proxies,
# CloudFront -> ALB (the ALB only accepts CloudFront + our own services), so
# trust those two hops and no more. Honest clients keep their real IP; a task
# definition value, if ever set, still overrides this.
ENV IP_TRUST_PROXY=2

# The base image runs as UID 1000 (`node`) and Directus reads extensions at
# start-up. Copy as root so ownership is right, then drop back — a COPY as the
# unprivileged user can land unreadable files and Directus skips them SILENTLY,
# which looks identical to not having copied them at all.
USER root

# OS SECURITY REFRESH (Dec 2026): directus/directus:11 (11.17.4) stopped receiving rebuilds in
# April, and the build cache kept those April OS packages in every release.
# `apk upgrade` pulls the current Alpine 3.23 patch builds (openssl, zlib,
# musl, busybox...) from the same 3.23 repositories. It does not touch Node
# (installed from a tarball, not apk) or any npm package. Bump OS_REFRESH to
# force the next refresh past the cache.
ARG OS_REFRESH=2026-12-08
RUN echo "os-refresh ${OS_REFRESH}" && apk upgrade --no-cache

# Each extension keeps its own directory name: Directus discovers extensions by
# scanning EXTENSIONS_PATH for directories whose package.json carries a
# `directus:extension` block. Flattening them would break discovery.
COPY directus/extensions/app-roles-sync/          /directus/extensions/app-roles-sync/
COPY directus/extensions/cast-custom-field-value/ /directus/extensions/cast-custom-field-value/
COPY directus/extensions/coupon-terms-guard/      /directus/extensions/coupon-terms-guard/
COPY directus/extensions/lock-project-owner/      /directus/extensions/lock-project-owner/
COPY directus/extensions/notify-on-change/        /directus/extensions/notify-on-change/
COPY directus/extensions/solve-clock/             /directus/extensions/solve-clock/
COPY directus/extensions/store-default-vendor/    /directus/extensions/store-default-vendor/
COPY directus/extensions/super-header-interface/  /directus/extensions/super-header-interface/

# The schema snapshot, so `directus schema apply` can run inside the container
# without mounting anything. The bootstrap job normally owns schema, but having
# the snapshot in the image makes a manual recovery possible from the task alone.
COPY directus/snapshot/ /directus/snapshot/

RUN chown -R node:node /directus/extensions /directus/snapshot

USER node

# Fail the BUILD if an extension is missing, rather than discovering it in
# production as a feature that quietly does not exist. `test -f` on each entry
# point is cheap and catches a bad COPY path immediately.
RUN set -eu; \
    for ext in app-roles-sync cast-custom-field-value coupon-terms-guard lock-project-owner notify-on-change solve-clock store-default-vendor; do \
      test -f "/directus/extensions/$ext/index.js" || { echo "MISSING: $ext/index.js"; exit 1; }; \
    done; \
    test -f /directus/extensions/super-header-interface/dist/index.js \
      || { echo "MISSING: super-header-interface/dist/index.js — run its build first"; exit 1; }; \
    echo "all extensions present"

# Inherits ENTRYPOINT/CMD and EXPOSE 8055 from the base image.
#
# NOTE for ECS: a stale "Loaded extensions" log line is NOT proof an extension
# is missing — Directus logs that list once at boot and it can lag. Verify by
# exercising the feature (the admin roles editor), not by reading the log.
