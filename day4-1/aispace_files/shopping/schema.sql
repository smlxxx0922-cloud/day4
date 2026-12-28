-- 서버가 시작할 때마다 실행한다. 여러 번 실행해도 있는 목록은 그대로 남는다.
CREATE TABLE IF NOT EXISTS shopping (
  id         bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  item       text NOT NULL,
  is_bought  boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT shopping_item_check
    CHECK (item ~ '[^[:space:]]' AND char_length(item) <= 100)
);

-- 테이블 주인도 RLS를 건너뛰지 못하게 FORCE까지 켠다.
ALTER TABLE shopping ENABLE ROW LEVEL SECURITY;
ALTER TABLE shopping FORCE ROW LEVEL SECURITY;

-- 누구나 읽기·추가·체크·삭제를 할 수 있다.
DROP POLICY IF EXISTS shopping_select ON shopping;
CREATE POLICY shopping_select ON shopping FOR SELECT USING (true);
DROP POLICY IF EXISTS shopping_insert ON shopping;
CREATE POLICY shopping_insert ON shopping FOR INSERT WITH CHECK (true);
DROP POLICY IF EXISTS shopping_update ON shopping;
CREATE POLICY shopping_update ON shopping FOR UPDATE USING (true) WITH CHECK (true);
DROP POLICY IF EXISTS shopping_delete ON shopping;
CREATE POLICY shopping_delete ON shopping FOR DELETE USING (true);

-- 서버 계정에 필요한 권한만 남긴다. 고치기는 체크(is_bought) 칸만 된다.
REVOKE ALL ON shopping FROM PUBLIC, CURRENT_USER;
GRANT SELECT, INSERT, DELETE, UPDATE (is_bought) ON shopping TO CURRENT_USER;
