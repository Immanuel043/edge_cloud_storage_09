"""Add zk_objects.metadata_binding

1 = encrypted_file_name / encrypted_file_key are AES-GCM AAD-bound to the
file id (client-chosen), so the server cannot swap them between files.
Existing rows are legacy (0).

Revision ID: 20261203_0001
Revises: 20260228_0001
Create Date: 2026-12-03
"""
from alembic import op
import sqlalchemy as sa

revision = '20261203_0001'
down_revision = '20260228_0001'
branch_labels = None
depends_on = None


def upgrade():
    op.add_column(
        'zk_objects',
        sa.Column('metadata_binding', sa.Integer(), nullable=False, server_default='0'),
    )


def downgrade():
    op.drop_column('zk_objects', 'metadata_binding')
