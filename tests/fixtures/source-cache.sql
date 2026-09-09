PRAGMA journal_mode=WAL;
DROP INDEX part_session_id_idx;
CREATE INDEX part_session_idx ON part(session_id);
CREATE TABLE migration(id TEXT PRIMARY KEY,time_completed INTEGER NOT NULL);
INSERT INTO migration VALUES ('20260510033149_session_usage',1);
CREATE TABLE data_migration(name TEXT PRIMARY KEY,time_completed INTEGER);
CREATE TABLE session(id TEXT PRIMARY KEY,parent_id TEXT,directory TEXT NOT NULL,
    title TEXT NOT NULL,cost REAL NOT NULL,time_created INTEGER NOT NULL,time_updated INTEGER NOT NULL);
CREATE TABLE event_sequence(aggregate_id TEXT PRIMARY KEY,seq INTEGER NOT NULL,owner_id TEXT);
CREATE TABLE event(id TEXT PRIMARY KEY,aggregate_id TEXT NOT NULL,seq INTEGER NOT NULL,type TEXT NOT NULL,data TEXT NOT NULL);
CREATE UNIQUE INDEX event_aggregate_seq_idx ON event(aggregate_id,seq);
INSERT INTO session VALUES ('a',NULL,'/p','A',0,1,1),('b',NULL,'/p','B',0,1,1),('e',NULL,'/p','E',0,1,1);
INSERT INTO message(id,session_id,time_created,data) VALUES
    ('a','a',100,'{"role":"user"}'),('b','b',200,'{"role":"user"}'),('e','e',300,'{"role":"user"}');
INSERT INTO event_sequence VALUES ('a',1,NULL),('b',1,NULL);
INSERT INTO event VALUES ('a1','a',1,'message.updated','{}'),('b1','b',1,'message.updated','{}');
