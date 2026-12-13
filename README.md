# 検索健康診断（kensaku-shindan）

Shopify ストアの商品検索を、ひらがな・全角英数字・ハイフンなし品番で自動テストする無料診断ページ。

- `index.html` — 公開ページ（GitHub Pages）
- `supabase/functions/search-check/` — 診断を実行する Supabase Edge Function（`kensa_scans`・`kensa_leads` テーブルを使用）
