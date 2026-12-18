#!/usr/bin/env bash
# Живая проверка запуска рекламы (задача 9 плана 2026-12-18-vk-ads-campaign-draft-and-launch).
#
# Что делает и чего НЕ делает:
#   • шаги 1–3 денег НЕ тратят: проверяют заслон запуска и сборку кампании с
#     датой старта ЗАВТРА — VK такую кампанию не крутит (issue AD_PLAN_OUT_OF_DATE_START);
#   • настоящий платный запуск (дата старта «сегодня») в скрипт НЕ входит:
#     сумма и день согласуются с владельцем отдельно.
#
# Запускать ПОСЛЕ выката, с машины, где есть доступ к проду:
#   DEBUG_SECRET=$(ssh dvolkov@212.113.106.202 "sed -n 's/^DEBUG_SECRET=//p' ~/spirits_back/.env") \
#     bash scripts/oneoff/2026-12-18-vk-ads-launch-live-check.sh
set -uo pipefail

BASE="${BASE:-https://my.linkeon.io}"
PHONE="${PHONE:-79656445804}"       # двойной номер владельца: SMS глушим ?nosms=1
SMS_UUID="898c938d-f094-455c-86af-969617e62f7a"
CHECK_UUID="a376a8ed-3bf7-4f23-aaa5-236eea72871b"
HDR="$(mktemp)"; trap 'rm -f "$HDR"' EXIT; chmod 600 "$HDR"

say() { printf '\n== %s\n' "$*"; }
code() { curl -s -o /dev/null -w '%{http_code}' "$@"; }

say "1. Маршруты черновиков без токена отвечают 401, а не 404"
for p in drafts "drafts/00000000-0000-4000-8000-000000000000" \
         "drafts/00000000-0000-4000-8000-000000000000/launch" \
         "drafts/00000000-0000-4000-8000-000000000000/stop"; do
  m=GET; case "$p" in *launch|*stop) m=POST;; esac
  printf '   %-60s %s\n' "$m /webhook/vk-ads/$p" "$(code -X "$m" -H 'Content-Type: application/json' -d '{}' "$BASE/webhook/vk-ads/$p")"
done

say "2. Вход тестовым номером (реальная SMS заглушена)"
curl -s -o /dev/null "$BASE/webhook/$SMS_UUID/sms/$PHONE?nosms=1"
CODE=$(curl -s -H @<(printf 'X-Debug-Secret: %s\n' "${DEBUG_SECRET:?нужен DEBUG_SECRET прода}") \
  "$BASE/webhook/debug/sms-code/$PHONE" | sed -n 's/.*"code"[: ]*"\{0,1\}\([0-9]\{4,6\}\).*/\1/p')
[ -n "$CODE" ] || { echo "   НЕТ КОДА — дальше нельзя"; exit 1; }
# Прод отдаёт ключи через дефис: access-token, не access_token.
TOKEN=$(curl -s "$BASE/webhook/$CHECK_UUID/check-code/$PHONE/$CODE" | sed -n 's/.*"access-token"[: ]*"\([^"]*\)".*/\1/p')
[ -n "$TOKEN" ] || { echo "   НЕТ ТОКЕНА — дальше нельзя"; exit 1; }
printf 'Authorization: Bearer %s\n' "$TOKEN" > "$HDR"
echo "   вход есть"

say "3. Список кампаний читается"
curl -s -H @"$HDR" "$BASE/webhook/vk-ads/drafts" | head -c 600; echo

say "4. Заслон: запуск без суммы и с чужой версией"
ID="${DRAFT_ID:-}"
if [ -z "$ID" ]; then
  echo "   DRAFT_ID не задан — пропускаю (черновик собирается в разговоре с ассистентом)"
else
  printf '   без тела                %s (ждём 400)\n' "$(code -X POST -H @"$HDR" -H 'Content-Type: application/json' -d '{}' "$BASE/webhook/vk-ads/drafts/$ID/launch")"
  printf '   чужая версия            %s (ждём 409)\n' "$(code -X POST -H @"$HDR" -H 'Content-Type: application/json' -d '{"version":999999,"amountRub":100}' "$BASE/webhook/vk-ads/drafts/$ID/launch")"
  printf '   сумма строкой           %s (ждём 400)\n' "$(code -X POST -H @"$HDR" -H 'Content-Type: application/json' -d '{"version":1,"amountRub":"100"}' "$BASE/webhook/vk-ads/drafts/$ID/launch")"
  printf '   чужой черновик          %s (ждём 404)\n' "$(code -H @"$HDR" "$BASE/webhook/vk-ads/drafts/11111111-1111-4111-8111-111111111111")"
fi

say "5. Наш собственный контур не задет"
printf '   /webhook/agents  %s\n' "$(code "$BASE/webhook/agents")"
echo "ГОТОВО. Платный запуск — отдельно и по согласованию с владельцем."
