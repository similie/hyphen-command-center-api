-- The tables of version 1.2.0, before sites and highlights. The update must work on these.
CREATE EXTENSION IF NOT EXISTS "uuid-ossp" WITH SCHEMA public;
COMMENT ON EXTENSION "uuid-ossp" IS 'generate universally unique identifiers (UUIDs)';
CREATE TABLE public.certificate (
    created_at timestamp with time zone NOT NULL,
    updated_at timestamp with time zone NOT NULL,
    id uuid DEFAULT public.uuid_generate_v4() NOT NULL,
    name character varying NOT NULL,
    identity character varying NOT NULL,
    cert text NOT NULL,
    key text NOT NULL,
    ca text DEFAULT false NOT NULL,
    cert_id text NOT NULL,
    cert_arn text
);
CREATE TABLE public.decoder (
    created_at timestamp with time zone NOT NULL,
    updated_at timestamp with time zone NOT NULL,
    id uuid DEFAULT public.uuid_generate_v4() NOT NULL,
    name character varying NOT NULL,
    description text,
    codec text NOT NULL
);
CREATE TABLE public.device (
    created_at timestamp with time zone NOT NULL,
    updated_at timestamp with time zone NOT NULL,
    id uuid DEFAULT public.uuid_generate_v4() NOT NULL,
    name character varying NOT NULL,
    identity character varying NOT NULL,
    notes text,
    assigned_identity character varying,
    meta jsonb DEFAULT '{}'::jsonb NOT NULL,
    lat double precision,
    lng double precision,
    owner uuid,
    profile uuid,
    last_touched timestamp with time zone,
    tz_offset_hours double precision
);
CREATE TABLE public.device_config (
    created_at timestamp with time zone NOT NULL,
    updated_at timestamp with time zone NOT NULL,
    id uuid DEFAULT public.uuid_generate_v4() NOT NULL,
    identity character varying NOT NULL,
    state integer DEFAULT 0 NOT NULL,
    meta jsonb DEFAULT '{}'::jsonb NOT NULL,
    action_name character varying,
    action_type character varying,
    topic character varying,
    value text,
    data text,
    "user" uuid,
    no_nullify boolean DEFAULT false NOT NULL
);
CREATE TABLE public.device_profile (
    created_at timestamp with time zone NOT NULL,
    updated_at timestamp with time zone NOT NULL,
    id uuid DEFAULT public.uuid_generate_v4() NOT NULL,
    name character varying NOT NULL,
    offline integer DEFAULT 15 NOT NULL,
    config_schema jsonb DEFAULT '{}'::jsonb NOT NULL,
    def_config_schema jsonb DEFAULT '{}'::jsonb NOT NULL,
    script text,
    avatar uuid,
    repository uuid,
    partitions jsonb DEFAULT '[]'::jsonb NOT NULL,
    cloud_flash boolean DEFAULT false NOT NULL
);
CREATE TABLE public.device_registration (
    created_at timestamp with time zone NOT NULL,
    updated_at timestamp with time zone NOT NULL,
    id uuid DEFAULT public.uuid_generate_v4() NOT NULL,
    identity character varying NOT NULL,
    function_count integer DEFAULT 0 NOT NULL,
    variable_count integer DEFAULT 0 NOT NULL,
    functions jsonb DEFAULT '[]'::jsonb NOT NULL,
    variables jsonb DEFAULT '[]'::jsonb NOT NULL,
    meta jsonb DEFAULT '{}'::jsonb NOT NULL
);
CREATE TABLE public.device_sensor (
    created_at timestamp with time zone NOT NULL,
    updated_at timestamp with time zone NOT NULL,
    id uuid DEFAULT public.uuid_generate_v4() NOT NULL,
    device uuid NOT NULL,
    sensor uuid NOT NULL,
    key character varying NOT NULL
);
CREATE TABLE public.device_streams (
    created_at timestamp with time zone NOT NULL,
    updated_at timestamp with time zone NOT NULL,
    id uuid DEFAULT public.uuid_generate_v4() NOT NULL,
    device character varying NOT NULL,
    topic character varying NOT NULL,
    payload bytea NOT NULL
);
CREATE TABLE public.forward_map (
    created_at timestamp with time zone NOT NULL,
    updated_at timestamp with time zone NOT NULL,
    id uuid DEFAULT public.uuid_generate_v4() NOT NULL,
    name character varying NOT NULL,
    description text,
    "values" jsonb DEFAULT '[]'::jsonb NOT NULL
);
CREATE TABLE public.forwarder (
    created_at timestamp with time zone NOT NULL,
    updated_at timestamp with time zone NOT NULL,
    id uuid DEFAULT public.uuid_generate_v4() NOT NULL,
    name character varying NOT NULL,
    enabled boolean DEFAULT true NOT NULL,
    topic_pattern character varying NOT NULL,
    targets jsonb NOT NULL,
    parameters jsonb DEFAULT '{}'::jsonb,
    owner uuid,
    owned_by character varying(32) DEFAULT 'system'::character varying,
    "order" integer DEFAULT 0 NOT NULL,
    template uuid,
    creator uuid
);
CREATE TABLE public.forwarder_template (
    created_at timestamp with time zone NOT NULL,
    updated_at timestamp with time zone NOT NULL,
    id uuid DEFAULT public.uuid_generate_v4() NOT NULL,
    name character varying NOT NULL,
    description text,
    enabled boolean DEFAULT true NOT NULL,
    condition text,
    decoder_ids text,
    map_ids text,
    transformer_ids text,
    targets jsonb NOT NULL,
    retry_policy jsonb,
    avatar uuid,
    owner uuid
);
CREATE TABLE public.heartbeat (
    created_at timestamp with time zone NOT NULL,
    updated_at timestamp with time zone NOT NULL,
    id uuid DEFAULT public.uuid_generate_v4() NOT NULL,
    device character varying NOT NULL,
    date integer DEFAULT 0 NOT NULL,
    network jsonb DEFAULT '{}'::jsonb NOT NULL,
    cell jsonb DEFAULT '{}'::jsonb NOT NULL,
    pow jsonb DEFAULT '{}'::jsonb NOT NULL,
    sys jsonb DEFAULT '{}'::jsonb NOT NULL
);
CREATE TABLE public.identity (
    created_at timestamp with time zone NOT NULL,
    updated_at timestamp with time zone NOT NULL,
    id uuid DEFAULT public.uuid_generate_v4() NOT NULL,
    name character varying DEFAULT 'Unnamed Connection'::character varying NOT NULL,
    "primary" boolean DEFAULT false NOT NULL,
    identity character varying NOT NULL,
    host character varying NOT NULL,
    port integer NOT NULL
);
CREATE TABLE public.parameter_value (
    created_at timestamp with time zone NOT NULL,
    updated_at timestamp with time zone NOT NULL,
    id uuid DEFAULT public.uuid_generate_v4() NOT NULL,
    name character varying NOT NULL,
    description text,
    key character varying NOT NULL,
    value character varying NOT NULL,
    secret boolean DEFAULT false NOT NULL,
    iv character varying,
    owner uuid,
    owned_by character varying(32) DEFAULT 'user'::character varying
);
CREATE TABLE public.repository (
    created_at timestamp with time zone NOT NULL,
    updated_at timestamp with time zone NOT NULL,
    id uuid DEFAULT public.uuid_generate_v4() NOT NULL,
    name character varying NOT NULL,
    url character varying NOT NULL,
    ssh_key text NOT NULL,
    branch character varying NOT NULL,
    container_name character varying NOT NULL,
    compose_name character varying NOT NULL,
    meta jsonb DEFAULT '{}'::jsonb NOT NULL
);
CREATE TABLE public.sensor (
    created_at timestamp with time zone NOT NULL,
    updated_at timestamp with time zone NOT NULL,
    id uuid DEFAULT public.uuid_generate_v4() NOT NULL,
    name character varying NOT NULL,
    identity character varying NOT NULL,
    description text,
    pins text,
    max integer DEFAULT 0 NOT NULL,
    sensor_type character varying DEFAULT 'generic'::character varying NOT NULL,
    avatar character varying,
    meta jsonb DEFAULT '{}'::jsonb NOT NULL
);
ALTER TABLE ONLY public.device
    ADD CONSTRAINT "PK_2dc10972aa4e27c01378dad2c72" PRIMARY KEY (id);
ALTER TABLE ONLY public.heartbeat
    ADD CONSTRAINT "PK_2eef6ae1f091f9a8900f60682fc" PRIMARY KEY (id);
ALTER TABLE ONLY public.forward_map
    ADD CONSTRAINT "PK_3c59bed6117fdcccb6d69c0a7fe" PRIMARY KEY (id);
ALTER TABLE ONLY public.parameter_value
    ADD CONSTRAINT "PK_44821e6332d33d4958ceb24bf93" PRIMARY KEY (id);
ALTER TABLE ONLY public.device_registration
    ADD CONSTRAINT "PK_479eed0c820e43787f9de9f753e" PRIMARY KEY (id);
ALTER TABLE ONLY public.forwarder
    ADD CONSTRAINT "PK_4d5f8cc1a1b235f4a7a9df902e1" PRIMARY KEY (id);
ALTER TABLE ONLY public.device_config
    ADD CONSTRAINT "PK_57cb6d1b1e0f26d33e2300cb7fd" PRIMARY KEY (id);
ALTER TABLE ONLY public.forwarder_template
    ADD CONSTRAINT "PK_77b77b9740b177da32989d5c37a" PRIMARY KEY (id);
ALTER TABLE ONLY public.device_streams
    ADD CONSTRAINT "PK_83638e95ac57f9a0d8d846ed1c4" PRIMARY KEY (id);
ALTER TABLE ONLY public.certificate
    ADD CONSTRAINT "PK_8daddfc65f59e341c2bbc9c9e43" PRIMARY KEY (id);
ALTER TABLE ONLY public.device_profile
    ADD CONSTRAINT "PK_ae770c65a823b79b3393ac30064" PRIMARY KEY (id);
ALTER TABLE ONLY public.repository
    ADD CONSTRAINT "PK_b842c26651c6fc0b9ccd1c530e2" PRIMARY KEY (id);
ALTER TABLE ONLY public.sensor
    ADD CONSTRAINT "PK_ccc38b9aa8b3e198b6503d5eee9" PRIMARY KEY (id);
ALTER TABLE ONLY public.device_sensor
    ADD CONSTRAINT "PK_d02db8e25ff2c698fcd3adb54fb" PRIMARY KEY (id);
ALTER TABLE ONLY public.decoder
    ADD CONSTRAINT "PK_d572fb923449d80cf21cda7b5ec" PRIMARY KEY (id);
ALTER TABLE ONLY public.identity
    ADD CONSTRAINT "PK_ff16a44186b286d5e626178f726" PRIMARY KEY (id);
ALTER TABLE ONLY public.identity
    ADD CONSTRAINT "UQ_192bfcbf1bfe1460bb8496fe656" UNIQUE (identity);
ALTER TABLE ONLY public.certificate
    ADD CONSTRAINT "UQ_3038a8046e4fc45024ec9762510" UNIQUE (identity);
ALTER TABLE ONLY public.certificate
    ADD CONSTRAINT "UQ_608f98f6fe02397aee66dce74ca" UNIQUE (cert_id);
ALTER TABLE ONLY public.sensor
    ADD CONSTRAINT "UQ_bb3fe0edca34a4de48ee3027e84" UNIQUE (identity);
ALTER TABLE ONLY public.device
    ADD CONSTRAINT "UQ_cbfde68686f9aedad17c15d2698" UNIQUE (identity);
ALTER TABLE ONLY public.certificate
    ADD CONSTRAINT "UQ_e6e1ac7177aa2edfe4b93d96f76" UNIQUE (cert_arn);
ALTER TABLE ONLY public.decoder
    ADD CONSTRAINT "UQ_ff8d338ca2ca43a5a670a349a71" UNIQUE (name);
