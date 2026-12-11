Card title: Show a "Last contacted" date on the Leads table

Description: Sales reps want to see when each lead was last contacted without opening the lead. The leads table already stores `last_contacted_at` (ISO timestamp, may be empty). Add a read-only "Last contacted" column to the Leads table that shows the date in the user's local time, or a dash when it is empty. Sorting by this column is nice to have. Nothing else on the page changes.

Out of scope (do not plan these): editing the date, new database columns, changes to the lead detail page, notifications.
