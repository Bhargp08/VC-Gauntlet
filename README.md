# VC Gauntlet

Six AI agents (VC, Customer, Competitor, Engineer, Red Team and Chair) debate a startup idea. The Chair returns **Go, Pivot or Kill**.

First place, Multiplayer Hackathon by Party, October 2026. Built with Dev Patel.

## How a debate runs

Specialist assessments, then a Red Team challenge, rebuttals, a pause for the founder to respond, and the Chair's verdict.

## Run it

The app is in [`projects/6db221e81402447b835e925767b72e7a`](projects/6db221e81402447b835e925767b72e7a). It needs Node 22.12+ or 24+.

```bash
cd projects/6db221e81402447b835e925767b72e7a
npm ci
npm test
npm run build
OPENAI_API_KEY=your-key npm start
```

Without a key the app says the AI provider is not configured. It never substitutes sample debates.

`conquest/` is a separate app, not part of VC Gauntlet.

---

# party-e272109946de49cf89c6b227f3596c83
party-managed:f3f08056-dd8b-4918-ab0d-13c242900b87
