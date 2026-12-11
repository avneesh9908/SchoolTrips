# Access screen — who goes on which trip

Every student follows the school roster: their own grade's trip, or the MLC (Manali)
trip for a Mavericks section. The **Access screen** is for the few students who go with
a different group, for example a Grade 6 student who travels with Grade 10.

No developer and no redeploy are needed to change it. Everything is saved in the app's
own Google Sheet.

## Who can do what

| Role | How they get it | What they can do |
|---|---|---|
| Owner super admin | Their email is in `ADMIN_EMAILS` on the server (set once) | Everything. Cannot be removed or changed from the screen, so nobody can lock them out |
| Super admin | Added on the Access screen by any super admin, role "Super admin" | Everything below, plus add and remove admins (event managers and super admins) |
| Event manager | Added on the Access screen by a super admin, role "Event manager" | Move students, remove a move, Reset, undo a Reset |
| Parent / student | The roster | See their trip. Nothing to do |

To add an admin: **Trip access** → **Admins** (at the bottom; only super admins see it) →
enter their Google email, pick **Event manager** or **Super admin**, click **Add**.
To change someone's role, add the same email again with the new role. Nobody can remove or
change their own access; another super admin has to do it.

Both see a **Trip access** button in the top bar after signing in with Google.

## The yearly cycle

1. During the year, the event manager moves the few students who need it.
2. When the next trip season starts (after the roster has moved everyone up a grade),
   the event manager clicks **Reset all exceptions**. Every student follows the roster again.
   A copy is kept in the sheet's "Reset history" tab, and **Undo last reset** brings it back.
3. Then they add that year's exceptions.

If a student's roster grade changes before Reset, the screen marks them
"Roster now says Grade 7", so it is easy to see.

## One-time setup (about 10 minutes)

1. **Make the sheet.** Create a new, empty Google Sheet, e.g. "Trip access (app)".
   Do not use one of the school's trip or roster sheets. The app creates its three
   tabs (`Managers`, `Exceptions`, `Reset history`) on first use.
2. **Service account.** If `GOOGLE_SERVICE_ACCOUNT_JSON` is not set on the server yet:
   in Google Cloud, create a service account, enable the **Google Sheets API**, create a
   JSON key, and paste the whole key into that server variable. The same account also
   reads the private student lists.
3. **Share the sheet** with the service account's email (it ends in
   `iam.gserviceaccount.com`) as **Editor**.
4. **Set `ACCESS_SHEET_ID`** on the server to the sheet's link, and redeploy once.
5. Sign in with an `ADMIN_EMAILS` address, open **Trip access**, and add the other admins.

After this, changes need no Railway visit and no redeploy. A move shows the next time
the student or parent signs in (the server re-reads the sheet within a minute).

## Good to know

- Students are matched by **Student ID**, which stays the same from year to year.
- The sheet never decides a grade. "Roster grade" in it is only a note of what the roster
  said when the move was made.
- Edit the sheet only through the screen. Typing in it directly works, but a mistake
  there is not checked.
- If the sheet can't be reached, sign-in still works; moves made earlier keep applying
  from the server's last copy until it restarts.
- `TRIP_ACCESS` (the older server variable) still works for anyone the sheet does not
  list. Once the screen is live, add those students on the screen and empty the variable.
