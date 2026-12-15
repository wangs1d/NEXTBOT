#!/bin/bash
# certbot deploy-hook: 续期成功后把新证书推送到阿里云 CDN
case "$RENEWED_LINEAGE" in
  *dl.nextbot.top)
    if openssl x509 -in "$RENEWED_LINEAGE/cert.pem" -noout -issuer | grep -qi "fake\|staging"; then
      echo "deploy-hook: staging cert, skip CDN push"
      exit 0
    fi
    echo "deploy-hook: pushing renewed cert for dl.nextbot.top to CDN"
    node /root/upload-cdn-cert.mjs dl.nextbot.top dl-nextbot-le-auto \
      "$RENEWED_LINEAGE/fullchain.pem" "$RENEWED_LINEAGE/privkey.pem"
    ;;
  *) echo "deploy-hook: skip (not dl.nextbot.top lineage)"; ;;
esac
