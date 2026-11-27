// =========== Copyright 2023 @ CAMEL-AI.org. All Rights Reserved. ===========
// Licensed under the Apache License, Version 2.0 (the "License");

export enum ActionType {
  EXIT = "exit",
  REFRESH = "refresh",
  SEARCH_USER = "search_user",
  SEARCH_POSTS = "search_posts",
  CREATE_POST = "create_post",
  LIKE_POST = "like_post",
  UNLIKE_POST = "unlike_post",
  DISLIKE_POST = "dislike_post",
  UNDO_DISLIKE_POST = "undo_dislike_post",
  REPORT_POST = "report_post",
  FOLLOW = "follow",
  UNFOLLOW = "unfollow",
  MUTE = "mute",
  UNMUTE = "unmute",
  TREND = "trend",
  SIGNUP = "sign_up",
  REPOST = "repost",
  QUOTE_POST = "quote_post",
  UPDATE_REC_TABLE = "update_rec_table",
  CREATE_COMMENT = "create_comment",
  LIKE_COMMENT = "like_comment",
  UNLIKE_COMMENT = "unlike_comment",
  DISLIKE_COMMENT = "dislike_comment",
  UNDO_DISLIKE_COMMENT = "undo_dislike_comment",
  DO_NOTHING = "do_nothing",
  PURCHASE_PRODUCT = "purchase_product",
  INTERVIEW = "interview",
  JOIN_GROUP = "join_group",
  LEAVE_GROUP = "leave_group",
  SEND_TO_GROUP = "send_to_group",
  CREATE_GROUP = "create_group",
  LISTEN_FROM_GROUP = "listen_from_group",
  /** 私信(密谋线):不进公共帖子表,只有收发双方可见。 */
  SEND_DM = "send_dm",
}

export enum RecsysType {
  TWITTER = "twitter",
  TWHIN = "twhin-bert",
  REDDIT = "reddit",
  RANDOM = "random",
}

export enum DefaultPlatformType {
  TWITTER = "twitter",
  REDDIT = "reddit",
}