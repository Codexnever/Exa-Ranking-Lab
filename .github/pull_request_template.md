## What changed

<!-- One problem per pull request. Describe the change and why. -->

## Verification

<!-- Which gates did you run? Paste the relevant result, not full logs. -->

- [ ] `npm run check-types`
- [ ] `npm run lint`
- [ ] `npm test -- --runInBand`
- [ ] `npm run build`

## Checklist

- [ ] No secrets or `.env.local` values are included
- [ ] Tests were added or updated for behaviour changes
- [ ] README, `.env.example`, or `docs/ARCHITECTURE.md` updated if setup or behaviour changed
- [ ] Metric semantics preserved (unjudged is not irrelevant; benchmark recall is benchmark-relative)
