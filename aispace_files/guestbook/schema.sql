-- 서버가 시작할 때마다 실행한다. 여러 번 실행해도 기존 글은 그대로 남는다.
CREATE TABLE IF NOT EXISTS guestbook (
  id         bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  name       text NOT NULL,
  message    text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT guestbook_name_check
    CHECK (name ~ '[^[:space:]]' AND char_length(name) <= 20),
  CONSTRAINT guestbook_message_check
    CHECK (message ~ '[^[:space:]]' AND char_length(message) <= 200)
);

-- 테이블 주인도 RLS를 건너뛰지 못하게 FORCE까지 켠다.
ALTER TABLE guestbook ENABLE ROW LEVEL SECURITY;
ALTER TABLE guestbook FORCE ROW LEVEL SECURITY;

-- 읽기와 쓰기 정책만 둔다. 고치기·지우기 정책은 만들지 않는다.
DROP POLICY IF EXISTS guestbook_select ON guestbook;
CREATE POLICY guestbook_select ON guestbook FOR SELECT USING (true);
DROP POLICY IF EXISTS guestbook_insert ON guestbook;
CREATE POLICY guestbook_insert ON guestbook FOR INSERT WITH CHECK (true);

-- 서버 계정에는 읽기와 쓰기 권한만 남긴다.
REVOKE ALL ON guestbook FROM PUBLIC, CURRENT_USER;
GRANT SELECT, INSERT ON guestbook TO CURRENT_USER;
