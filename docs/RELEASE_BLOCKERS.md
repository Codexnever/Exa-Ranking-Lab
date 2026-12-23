# Release status

The live demo is deployed at https://exa-ranking-lab.vercel.app (desktop-only,
sign-in required, bring your own Exa key). CI runs on `main`.

Known gaps before a tagged v1 release:

1. Authenticated end-to-end evaluation smoke flows against the live Appwrite
   project are not yet documented as verified.
2. Product screenshots have not been captured from the verified deployment.
3. Core Appwrite collections have no provisioning script yet (see
   `docs/APPWRITE_SETUP.md`); only evaluation collections are provisioned.
4. The lint baseline contains warnings (zero errors); reduce incrementally.
5. Full git-history secret scan has not been run.

Do not mark a tagged release ready until `RELEASE_CHECKLIST.md` is completed
against the intended environment.
