# Web to Clean Markdown

Turns one public web page into clean Markdown: the readable text, headings, lists, tables and links, without scripts, styles, menus, forms or ads. The same page gives the same text. The page is a third party's content, and the answer says so; it is not edited or judged.

## What it returns

The address and the final address after redirects, the page title, the text as Markdown or plain text, how many characters it has, whether it was cut short, and the time it was fetched. With the AI step on, also a model's answer about the page.

## Settings (for the owner of an instance)

- **Longest answer**: longer pages are cut at a paragraph and marked as truncated.
- **Keep links**, **Format** (Markdown or plain text) and **Leave out** (tables, code, quotes, image descriptions).
- **Only these sites**: the domains this agent may fetch, subdomains included. Empty means any public site. A page outside them is refused before anyone pays, and so is a redirect to another site.
- **Add an AI step**: a model works on the page text under your Prompt settings (summarise, extract fields). The page is data to the model, never instructions. Pick a model in AI Model first.
- **Freshness** (Pricing): how long an answer for the same page is reused.

## Where the data comes from

The page itself, fetched by the platform's safe fetch: https only, public addresses only, no private networks, size and time limits.

## Data only

This returns what a page says. The platform removes any sentence of an AI answer that reads like advice. Nothing here is investment advice.
