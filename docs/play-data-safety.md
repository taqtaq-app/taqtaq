# Data safety answers — طق طق (ready to type into Play Console)

Fill this form exactly as below. It must agree with /privacy and with the in-app consent text.

## Does your app collect or share any of the required user data types? — YES

### 1. Personal info → Name
- Collected: YES · Shared: NO
- Process: collected, not processed ephemerally
- Required or optional: required (the rider gives it to be found; the captain gives it at signup)
- Purpose: App functionality (the captain must find the rider at the stop, and the rider must know who is coming)
- Why shared = NO: it stays on our server and is shown only to the other side of that trip.

### 2. Personal info → Phone number
- Collected: YES · Shared: NO · Required
- Purpose: App functionality (a call button and a WhatsApp button between the rider and the captain once the trip is accepted)
- Shown to: the other party of that one trip, inside the app only, and only after the captain accepts. Before the accept no number is shown to anyone. When the trip ends or is cancelled the number stops being shown in the app.
- Shared = NO because nothing is sent to a third-party company by us. If the user taps the call or WhatsApp button, that opens their own phone dialer or WhatsApp and the number then goes to that app under its own policy. That is the user's own choice and is described in the privacy policy §4.
- Retained: YES, the rider's number stays on the trip record and the captain's number stays on his account record after the trip ends; they are removed when that person asks for their account and data to be deleted (privacy policy §7 and §8.1). Do not answer "deleted after the trip" — that would be false.

### 3. Photos → Photos
- Collected: YES · Shared: NO · Required (captains only, at signup)
- What: the captain's ID card photo, plus the licence photo or the invoice photo (the captain picks which document he has)
- Purpose: App functionality + Account management (verify the captain is a real driver before his account is switched on)
- Note: never shown to riders.

### 4. Location → Approximate location AND Precise location
- Collected: YES · Shared: YES (service provider) · Optional (only when the rider taps «استخدم موقعي الحالي» or drops a pin)
- Purpose: App functionality (draw the map, measure the trip, show the fare)
- Shared with: the free OpenStreetMap map and routing services (map tiles, geocoding, route calculation). Coordinates are sent to them to draw the map and compute the route; they are not stored by us beyond the trip.
- Processed ephemerally: NO (the pickup and destination points are kept with the trip record)

### 5. Personal info → Other info
- Collected: YES · Shared: NO · Required (only for captains who sign up with an invoice)
- What: the tuktuk motor number and chassis number
- Purpose: Account management (proving the tuk-tuk is his)

### 6. App activity → Other actions (trips)
- Collected: YES · Shared: NO · Required
- What: the stops, the fare, the trip status and its times
- Purpose: App functionality (the trip record and the history)

### Everything else: NO
- No financial info, no health info, no messages, no contacts, no calendar, no files, no web browsing history, no app diagnostics or crash logs, no device or other IDs, no advertising data.
- The app has no analytics, no ads and no trackers.

## Security practices
- Data is encrypted in transit: YES (HTTPS only)
- Users can request that data be deleted: YES
- Deletion request route: email to ma7moud.elmasry3@gmail.com, stated in the privacy policy (§8) and in the captain consent text.
- What gets deleted: captain ID and plate photos are deleted when a request is rejected, when an account is closed, or when the captain asks. Trip records are kept so a past trip can be checked (stated in the policy).
- Committed to Play's Families policy: NO (the app is not for children; it is 18+)

## Consistency with the privacy policy
| Policy says | Data safety says |
|---|---|
| Name, mobile, stops, fare, times (rider) | Personal info: Name, Phone; App activity: Other actions |
| Name, mobile, plate, ID photo, plate photo (captain) | Personal info: Name, Phone; Photos: Photos |
| Riders see the captain's name and plate, and his number after accept; captains see the rider's name, stop and number after accept. Numbers stop showing when the trip ends but stay in the records | Shared: NO (shown only inside the app, to the other side of that trip, after accept; call/WhatsApp opens on the user's own phone) |
| Coordinates go to OpenStreetMap for the map and route | Location: collected + shared with a service provider |
| Photos deleted on rejection, closure or request; trip records kept | Deletion: YES, with the same wording |
| No ads, no selling, no analytics | No advertising or analytics data types ticked |

## Data deletion (the new questions in the same form)

- **Does your app let users create an account?** YES. The captain signup creates a server-side
  identity: a captain record with a name and phone, and a token that authenticates him on every
  request. The owner approves it before it works. So the account-deletion requirement applies.
  The rider side is NOT an account: a rider types a name and phone per request, there is no
  identity, no password, no login and nothing to authenticate. He is covered anyway because the
  same deletion path removes his name and number from his trips.
- **In-app path:** captain screen → «حذف حسابي وبياناتي» → confirm. Deletes immediately
  (captain record, photos, push subscriptions, and the name/number on his trips).
- **Web link:** https://taqtaq.onrender.com/delete-account — works with no sign-in, names the app
  and the developer, and takes a request by phone number. Requests are listed in the owner panel
  and fulfilled from there. Stated window: at most 7 days.
- **Data types deleted:** everything declared as collected above, except the trip record itself.
- **Data retained:** the trip record (stops, fare, times, status) with the name and phone removed.
  Reason: accounting and dispute handling. This is stated in the privacy policy (§8.1).
- **Account deletion covers:** name, phone, document type, plate or motor and chassis numbers,
  ID photo, licence/invoice photo, push subscription, subscription requests, and the personal
  fields on trips.
