# 樂福 menu: how `menu.json` follows the printed menu

Source of truth: the shop's printed menu, PDF dated 2026.02.10
(`2026.02.10-out-cs6.pdf`, kept by the owner, not in this repo).
`menu.json` was checked against it item by item on 2026-12-28. The item
list and prices are only in `menu.json`, not repeated here. This file used
to hold a transcription of a phone photo; that version is in git history.

## How the printed menu maps to `menu.json`

| On the printed menu | In `menu.json` |
|---|---|
| A box in the +起司 / +生菜 / +蛋 columns | That extra is offered on that item. No box, no extra |
| 酥皮 / 豆皮 / 抓餅 columns (蛋餅類) | `eggPancakeBase`, on every 蛋餅, one choice |
| 吐司 / 厚片 columns | `priceThin` / `priceThick`; only one box → a plain `price` (or `priceThick: null`) |
| Green highlight (蛋奶素) | `"tags": ["veg"]` |
| Pink highlight (熱門商品) | `"tags": ["popular"]` |
| 半熟 / 全熟 under 鐵板麵's 荷包蛋 | Two separate add-ons, +10 each |

## Where `menu.json` differs on purpose

* 蛋餅類 prints 生菜肉排 twice, with the same price and boxes. It's listed once.
* Drinks are printed as 120oz / 140oz. The real sizes are 12oz / 14oz.
* 黃金蛋 (甜甜Der) is sold as 厚片 only, so that's in its name.
* "21:00 前可用Line訂購" was for orders sent as a chat message. The app takes
  orders by pickup time instead, with no 21:00 cutoff.
* 內用 isn't offered: the app is pickup only.

147 items: 吐司類 22, 蛋餅類 24, 墨西哥捲餅 6, 可頌類 14, 漢堡類 9, 滿福堡 10,
法式類 7, 貝果類 12, 甜甜Der 9, 軟法類 5, 沙拉類 2, 潛艇堡 2, 鐵板麵 1,
點心 / 炸物類 15, 飲品 9.
