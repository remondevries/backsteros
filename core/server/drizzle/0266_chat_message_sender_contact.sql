-- Who a reply is shown from in the website chat: the assignee when it was sent.
ALTER TABLE "chat_messages"
  ADD COLUMN IF NOT EXISTS "sender_contact_id" text
  REFERENCES "contacts"("id") ON DELETE SET NULL;
