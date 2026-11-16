from celery import shared_task


@shared_task(name="publishing.publish_wordpress", ignore_result=True, soft_time_limit=60, time_limit=75,
             acks_late=True, reject_on_worker_lost=True, max_retries=0)
def publish_wordpress_task(publication_id):
    # Redelivery is safe: only a queued row can send, and it is marked sending before the request leaves.
    from .wordpress import execute_publication
    return execute_publication(publication_id)


@shared_task(name="publishing.schedule_meta", ignore_result=True, soft_time_limit=60, time_limit=75,
             acks_late=True, reject_on_worker_lost=True, max_retries=0)
def schedule_meta_task(schedule_id):
    # Redelivery is safe: only a queued row can send, and it is marked sending before the request leaves.
    from .meta_schedule import execute_schedule
    return execute_schedule(schedule_id)


@shared_task(name="publishing.publish_site_api", ignore_result=True, soft_time_limit=75, time_limit=90,
             acks_late=True, reject_on_worker_lost=True, max_retries=0)
def publish_site_api_task(publication_id):
    # Redelivery is safe: only a queued row can send, and it is marked sending before the create request leaves.
    from .site_api import execute_publication
    return execute_publication(publication_id)
