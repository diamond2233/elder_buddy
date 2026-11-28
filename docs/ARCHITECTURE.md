# Saathi - Architecture

Two diagrams (they draw themselves on GitHub), and a short walk through one request.

## 1. Application architecture

```mermaid
flowchart LR
    subgraph Phone["Phone: Expo React Native app"]
        Shell["Native shell: login, tabs, Profile, fingerprint lock"]
        WV["WebView showing the web screens"]
        Notif["Local notifications: dose reminders and caregiver alerts"]
        Cache["Offline cache and sync queue (AsyncStorage)"]
        Secure["Secure storage: login token"]
    end
    Laptop["Laptop browser: caregiver dashboard"]
    subgraph Server["Server: FastAPI"]
        Static["Web screens at /app: HTML, CSS, JavaScript"]
        API["REST API: login, medicines, doses, alerts, assistant"]
        Rules["Safety rules table: plain Python"]
    end
    DB[("Database: SQLite in development, PostgreSQL in production")]
    AI["Google Gemini: reads the typed words, writes a short summary"]

    Shell --> WV
    Shell --> Secure
    Shell --> Cache
    Shell --> Notif
    WV -->|loads pages| Static
    WV -->|calls| API
    Laptop -->|loads pages| Static
    Laptop -->|calls| API
    Cache -->|sends the Taken and Skip actions saved offline| API
    API --> DB
    API --> Rules
    API -->|typed text only, family names removed| AI
```

**How to read it**

- The phone app is a thin native shell. Login, Profile, the fingerprint lock and the offline screens are native. The other tabs show web pages from the server inside a WebView.
- The same web pages open in a laptop browser. That is how the caregiver dashboard is shown on a big screen.
- Reminders are made **on the phone** (local notifications), so they work with no internet.
- With no connection, the phone shows its saved copy of the schedule. Taken and Skip presses wait in a queue and are sent when the server is reachable again.
- The AI is called only from the server. It never decides anything about safety: the rules table does.

## 2. Database (ER diagram)

```mermaid
erDiagram
    households ||--o{ users : "has"
    households ||--o{ medicines : "has"
    households ||--o{ ai_plans : "has"
    medicines ||--o{ schedule_times : "has"
    medicines ||--o{ dose_logs : "has"
    users ||--o{ ai_plans : "creates and decides"

    households {
        int id PK
        string name
    }
    users {
        int id PK
        int household_id FK
        string name
        string role "elder or caregiver"
        string pin_hash "random salt and PBKDF2 hash"
    }
    medicines {
        int id PK
        int household_id FK
        string name
        string strength "for example 5 mg"
        string purpose "for example Blood pressure"
        int pills_per_dose
        int stock "tablets left"
        int refill_threshold
        boolean with_food
        boolean active "false means deleted"
        boolean as_needed "only when needed: no times, no reminders"
    }
    schedule_times {
        int id PK
        int medicine_id FK
        string time_of_day "HH:MM"
    }
    dose_logs {
        int id PK
        int medicine_id FK
        datetime scheduled_for "India time"
        string status "pending, taken, skipped or missed"
        datetime acted_at
    }
    ai_plans {
        int id PK
        int household_id FK
        int created_by FK
        string goal_text
        string status "pending, approved or rejected"
        string plan_json "the whole draft plan"
        datetime created_at
        int decided_by FK
        datetime decided_at
    }
```

**Notes**

- A **household** is one family. Every medicine, dose and plan belongs to a household, and every query is limited to the caller's household.
- A **dose_log** is one dose on one day. For an "only when needed" medicine, a log row is made each time "I took one" is pressed.
- `ai_plans.plan_json` holds the whole draft (items, flags with reasons, steps). Medicines are only created when a caregiver approves the plan.
- Indexes created at start: `dose_logs(medicine_id, scheduled_for)`, `medicines(household_id, active)`, `users(household_id)`, `schedule_times(medicine_id)`, `ai_plans(household_id, status)`.

## 3. How a request flows

**From a typed or spoken goal to an approved plan to reminders**

1. **Words in.** In Ask Saathi, the user types or dictates ("I take metformin twice a day and ibuprofen when my knee hurts"). Dictation uses the phone keyboard's own microphone.
2. **Draft.** The web page calls `POST /assistant/plan`. The server removes family names, phone numbers and emails from the text, then asks Gemini to turn it into a list of medicines. If Gemini is unavailable, a simple keyword reader does the same job.
3. **Check.** The fixed **rules table** looks at the new medicines together with the household's existing ones and makes flags, each with a short reason and a question for the doctor. Times are only suggestions.
4. **Show.** The draft plan is saved as *pending* and shown with a summary, the flags, and a "How I decided" list of steps (who did each: AI, rules table, or the app).
5. **Approve.** Only a caregiver can approve. If there are flags, they must tick "I will ask my doctor or pharmacist" first. Only now are the medicines and their times created.
6. **Reminders.** The phone is told that data changed, fetches today's doses and the medicines, and schedules a notification for every dose time in the next two days (and a follow-up 15 minutes later). Taking a dose cancels its follow-up.
7. **Offline.** If the connection drops, the phone keeps the saved schedule on screen. Actions taken meanwhile are queued and sent in order when the server answers again.
